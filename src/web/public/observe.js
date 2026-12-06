import { els } from "./store.js"
import { el } from "./web-utils.js"
import { numberOf } from "./time-format.js"
import { request } from "./api.js"
import {
  DASH,
  countText,
  tokenText,
  bytesText,
  millisText,
  ratioText,
  stampText,
  epochText,
  agoText,
  sharePercent,
  spanPercent,
  formatMetric,
  metricKindOf,
  metricUnitOf,
  metricPairText,
} from "./format.js"
import { levelOf, dotOf, stackedBar, fillBar, meterBar, dataRow, statCard, tileGrid, fold, metricRow, uiList } from "./ui.js"
import { chartBlock, flushCharts, legendOf, daySpec, kindsSpec, neverSpec, lagSpec, dreamSpec } from "./charts.js"
import { objectOf, readObserve } from "./observe-read.js"

const OBSERVE_API = "/api/observe"
const OBSERVE_FRESH_QUERY = "?fresh=1"
const OBSERVE_POLL_MS = 30_000
const OBSERVE_SLOW_LIMIT = 8
const OBSERVE_DREAM_LIMIT = 10
const OBSERVE_DEFAULT_LAG_THRESHOLD = 200
const OBSERVE_DEFAULT_WORKTREE_THRESHOLD = 6
const OBSERVE_LEVELS = { ok: "正常", warn: "注意", fail: "失败" }
const OBSERVE_KNOWN_BAD = "指标本身有问题"
const OBSERVE_SLOW_NOTE = "慢操作只有均值与最大值，没有分位"
const USAGE_PARTS = [
  { tone: "a", name: "输入 prompt", field: "promptTokens", short: "发给模型的内容" },
  { tone: "b", name: "输出 completion", field: "completionTokens", short: "模型生成的内容" },
]
const HELP_LABEL = "说明"
const TOKEN_HELP_LINES = [
  "输入 prompt：发给模型的内容，含对话历史、指令、工具定义",
  "输出 completion：模型生成的内容",
]
const HIT_NAME = "缓存命中率"
const HIT_NOTE = "输入中从服务商缓存读到的部分：不用重算，通常便宜得多"
const HIT_SCOPE = "今天 / 昨天 / 近 7 天均值"
const BUDGET_NAME = "预算"
const BUDGET_HELP = "怎么算的"
const BUDGET_SCOPE = "口径：只统计调度器（kind=scheduler）这一类的计费 token，缓存部分按服务商折算；这是本地估算，不是账单。"
const BUDGET_EFFECT = "后果：超过上限后调度器暂停派单，直到重置。"
const BUDGET_RESET = "重置：每天按本地日期零点重新计数。"
const TREND_NAME = "token"
const TREND_SLOTS = ["今天", "昨天", "近 7 天均值"]
const TREND_VERSUS = "今天 vs 7 日均值"
const TREND_VERSUS_NOTE = "输入与输出的今天、昨天与近 7 天均值，最后一列是今天占近 7 天均值的比例"
const DISK_FIELDS = [
  ["memory.db", "memoryDbBytes"],
  ["store.sqlite", "storeSqliteBytes"],
  ["events.jsonl", "eventsJsonlBytes"],
  ["jobs", "jobsBytes"],
  ["worktrees", "worktreesBytes"],
]

const observeView = { data: null, loaded: false, error: false }

function fill(node, rows) {
  if (!node) return
  node.replaceChildren(...rows)
}

function metricCell(name, value) {
  return statCard({ label: name, value, inline: true })
}

function usageTitle(bucket) {
  return `${countText(bucket.calls)} 次 · 输入 ${tokenText(bucket.promptTokens)} · 输出 ${tokenText(bucket.completionTokens)} · 缓存命中 ${ratioText(cacheRate(bucket))}`
}

function statOf(name, bucket, today) {
  if (bucket === null) return statCard({ label: name, value: DASH, emphasis: today })
  return statCard({ label: name, value: countText(bucket.calls), emphasis: today, title: usageTitle(bucket) })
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
    labelSize: "mid",
    value: ratioText(today),
    visual: meterBar({ percent: hitPercent(cost.today) }),
    title: HIT_SCOPE,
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
  name.append(trendDot(), el("span", "observe-trend-name", part.name), el("span", "observe-trend-note", part.short))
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
  if (item.knownBad !== null) return "warn"
  return "ok"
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
  if (lines.length > 0 && (item.breached || item.knownBad !== null)) {
    row.append(fold({ label: "展开", className: "observe-more", lines }))
  }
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

function dayPart(cost) {
  if (cost === null || cost.days.length === 0) return []
  return [chartBlock((width) => daySpec(cost.days, width))]
}

function kindsPart(cost) {
  if (cost === null || cost.byKind.length === 0) return []
  return [chartBlock((_width, state) => kindsSpec(cost.byKind, state))]
}

function renderCost(cost) {
  const trend = trendParts(cost)
  const hit = hitParts(cost)
  fill(els.observeCost, cost === null ? [] : [statOf("今天调用", cost.today, true), statOf("昨天调用", cost.yesterday, false), statOf("近 7 天日均", cost.avg7d, false)])
  fill(els.observeTokens, tokenParts(cost))
  fill(els.observeHit, hit)
  if (els.observeHit) els.observeHit.hidden = hit.length === 0
  fill(els.observeTrend, trend)
  fill(els.observeChart, dayPart(cost))
  fill(els.observeKinds, kindsPart(cost))
  fill(els.observeNotes, cost === null ? [] : cost.notes.map((note) => el("li", "observe-note", note)))
}

function distributionPart(name, entries, options) {
  const share = options === undefined || options.share !== false
  const total = entries.reduce((sum, entry) => sum + (numberOf(entry.count) ?? 0), 0)
  const row = el("div", "observe-dist")
  row.append(el("span", "observe-dist-name", name))
  if (share) row.append(el("span", "observe-dist-total is-mono", countText(total)))
  const list = el("div", "observe-dist-list")
  for (const entry of entries) {
    const item = el("span", "observe-dist-item")
    if ((numberOf(entry.count) ?? 0) === 0) item.dataset.zero = "true"
    if (entry.level !== undefined) item.dataset.level = entry.level
    const count = countText(entry.count)
    item.title = share ? `${entry.key} ${count} · ${sharePercent(entry.count, total)}%` : `${entry.key} ${count}`
    item.append(el("span", "observe-dist-key", entry.key), el("span", "observe-dist-count is-mono", count))
    list.append(item)
  }
  row.append(list)
  return row
}

function funnelParts(pump) {
  if (pump === null) return []
  const broken = pump.ready !== null && pump.ready > 0 && pump.pumpable === 0
  const steps = [
    { key: "ready", count: pump.ready },
    { key: "pumpable", count: pump.pumpable, level: broken ? "fail" : undefined },
    { key: "pumped", count: pump.pumped },
    { key: "workersStarted", count: pump.workersStarted },
  ]
  return [distributionPart("泵", steps, { share: false })]
}

function pumpFlagText(pump) {
  if (pump === null) return null
  const ready = numberOf(pump.ready)
  const pumpable = numberOf(pump.pumpable)
  if (ready === null || pumpable === null) return null
  if (ready <= 0 || pumpable !== 0) return null
  return "断流"
}

function pumpParts(scheduler) {
  if (scheduler === null) return []
  const pump = scheduler.pump
  if (pump === null) return []
  const cells = [
    metricCell("泵", pump.enabled ? "开" : "关"),
    metricCell("暂停", scheduler.paused ? "是" : "否"),
    metricCell("连续失败", countText(pump.backoffFailures)),
    metricCell("今日唤醒", `${countText(pump.wakesToday)} / ${countText(pump.wakeCap)}`),
  ]
  if (scheduler.reason !== null) cells[1].title = scheduler.reason
  const parts = [metricRow({ cells })]
  const lines = []
  if (pump.lastReason !== null) lines.push(`${pump.lastReason} · ${stampText(pump.lastReasonAt)}`)
  if (scheduler.lastSkipReason !== null) lines.push(`跳过：${scheduler.lastSkipReason}`)
  if (lines.length > 0) parts.push(fold({ label: "上次原因", lines }))
  return parts
}

function budgetSentence(limit, spent) {
  if (limit === null || limit <= 0) return "未设上限"
  if (spent >= limit) return `今天已用 ${countText(spent)}，超出 ${countText(spent - limit)}`
  return `今天已用 ${countText(spent)}，还剩 ${countText(limit - spent)}`
}

function budgetParts(scheduler) {
  if (scheduler === null) return []
  const limit = numberOf(scheduler.budget)
  const spent = numberOf(scheduler.todayBillableTokens) ?? 0
  const capped = limit !== null && limit > 0
  const over = capped && spent >= limit
  const say = el("p", "observe-budget-say")
  say.append(el("span", "observe-budget-name", BUDGET_NAME), el("span", null, budgetSentence(limit, spent)))
  if (over) say.dataset.level = "over"
  const lines = [BUDGET_SCOPE, BUDGET_EFFECT, BUDGET_RESET]
  const raw = numberOf(scheduler.todayTokens)
  if (raw !== null && raw !== spent) {
    lines.push(`不计费口径的今天 ${countText(raw)}（含缓存命中，比计费口径多）；已抑制日志 ${countText(scheduler.suppressed)} 条`)
  }
  return [
    say,
    meterBar({ percent: capped ? sharePercent(spent, limit) : 0, tone: over ? "fail" : undefined }),
    fold({ label: BUDGET_HELP, className: "observe-help", lines }),
  ]
}

function heartbeatParts(heartbeat) {
  if (heartbeat === null) return []
  const row = el("div", heartbeat.blocked ? "observe-heart is-blocked" : "observe-heart")
  row.append(dotOf(heartbeat.blocked ? "fail" : "ok"), el("span", "observe-heart-name", "心跳"), el("span", "observe-heart-value", heartbeat.blocked ? "卡住" : "通"))
  const lines = []
  if (heartbeat.lastError !== null) lines.push(`上次错误：${heartbeat.lastError}`)
  if (heartbeat.lastSkipReason !== null) lines.push(`上次跳过：${heartbeat.lastSkipReason}`)
  if (lines.length > 0) row.append(fold({ label: "详情", className: "observe-more", lines }))
  return [row]
}

function clockParts(scheduler) {
  if (scheduler === null) return []
  const beat = scheduler.heartbeat
  const beatAt = (name) => (beat === null ? DASH : stampText(beat[name]))
  return [
    metricRow({
      columns: "2",
      cells: [
        metricCell("上次 tick", epochText(scheduler.lastTickAt)),
        metricCell("计数起点", epochText(scheduler.countersSince)),
        metricCell("检查", beatAt("lastCheckAt")),
        metricCell("派单", beatAt("lastDispatchAt")),
        metricCell("tick", beatAt("lastTickAt")),
        metricCell("结算", beatAt("lastSettleAt")),
      ],
    }),
  ]
}

function renderScheduler(scheduler) {
  fill(els.observeFunnel, funnelParts(scheduler === null ? null : scheduler.pump))
  if (els.observePumpFlag) {
    const flag = scheduler === null ? null : pumpFlagText(scheduler.pump)
    els.observePumpFlag.textContent = flag === null ? "" : flag
    els.observePumpFlag.hidden = flag === null
  }
  fill(els.observeBudget, budgetParts(scheduler))
  fill(els.observeTicks, scheduler === null ? [] : [distributionPart("tick", scheduler.ticks)])
  fill(els.observeSkipped, scheduler === null ? [] : [distributionPart("跳过", scheduler.skipped)])
  fill(els.observePump, scheduler === null ? [] : pumpParts(scheduler))
  fill(els.observeHeartbeat, scheduler === null ? [] : heartbeatParts(scheduler.heartbeat))
  fill(els.observeClock, clockParts(scheduler))
}

function thresholdOf(verdict, metric, fallback) {
  if (verdict === null) return fallback
  const item = verdict.items.find((entry) => entry.metric === metric)
  if (item === undefined || item.threshold === null) return fallback
  return item.threshold
}

function lagParts(lag, threshold) {
  if (lag === null) return []
  const limit = numberOf(threshold) ?? OBSERVE_DEFAULT_LAG_THRESHOLD
  const meta = metricRow({
    cells: [metricCell("采样", countText(lag.samples)), metricCell("超 200ms", countText(lag.over200)), metricCell("阻塞", countText(lag.blockedCount))],
  })
  return [chartBlock(() => lagSpec(lag, limit)), meta]
}

function opRow(op) {
  const row = el("div", "observe-op")
  row.append(el("span", "observe-op-name", op.op === "" ? DASH : op.op), el("span", "observe-op-figures is-mono", `均 ${millisText(op.avgMs)} · 最大 ${millisText(op.maxMs)} · ${countText(op.count)} 次`))
  row.title = `${countText(op.count)} 次 · 均 ${millisText(op.avgMs)} · 最大 ${millisText(op.maxMs)} · 最近 ${millisText(op.lastMs)} · ${stampText(op.lastAt)}`
  return row
}

function opParts(slow) {
  if (slow === null) return []
  const ops = slow.ops
    .slice()
    .sort((left, right) => (numberOf(right.avgMs) ?? 0) - (numberOf(left.avgMs) ?? 0))
    .slice(0, OBSERVE_SLOW_LIMIT)
  const meta = metricRow({ cells: [metricCell("阈值", millisText(slow.thresholdMs)), metricCell("共", countText(slow.total))] })
  return [meta, uiList({ rows: ops.map(opRow) }), el("p", "observe-caption", OBSERVE_SLOW_NOTE)]
}

function readParts(reads) {
  if (reads === null) return []
  const order = [
    ["hit", reads.hit],
    ["full", reads.full],
    ["incr", reads.incr],
    ["window", reads.window],
  ]
  const buckets = order.map(([name, bucket]) => {
    const count = bucket === null ? null : numberOf(bucket.reads)
    const ms = bucket === null ? null : numberOf(bucket.ms)
    return { name, bucket, each: count !== null && count > 0 && ms !== null ? ms / count : null }
  })
  let peak = 0
  for (const entry of buckets) if (entry.each !== null && entry.each > peak) peak = entry.each
  const rows = buckets.map((entry) => {
    const bar = fillBar({ percent: entry.each === null ? 0 : Math.round(spanPercent(entry.each, peak)), size: "thin" })
    const title = entry.bucket === null ? "" : `${countText(entry.bucket.reads)} 次 · rows ${countText(entry.bucket.rows)} · ${millisText(entry.bucket.ms)} · sql ${millisText(entry.bucket.sqlMs)}`
    const reads = entry.bucket === null ? "" : ` · ${countText(entry.bucket.reads)} 次`
    return dataRow({ label: entry.name, value: entry.each === null ? DASH : `${millisText(entry.each)}/次${reads}`, visual: bar, focus: entry.name === "full", title })
  })
  const meta = metricRow({ cells: [metricCell("读法", reads.incremental ? "增量" : "全量"), metricCell("uptime", millisText(reads.uptimeMs))] })
  return [meta, uiList({ rows })]
}

function renderLatency(latency, verdict) {
  const lagThreshold = thresholdOf(verdict, "loopLag.p99Ms", OBSERVE_DEFAULT_LAG_THRESHOLD)
  fill(els.observeLag, latency === null ? [] : lagParts(latency.loopLag, lagThreshold))
  fill(els.observeSlow, latency === null ? [] : opParts(latency.slowOps))
  fill(els.observeReads, latency === null ? [] : readParts(latency.eventReads))
}

function memoryParts(memory) {
  if (memory === null) return []
  const side = metricRow({
    columns: "1",
    cells: [
      metricCell("edges", countText(memory.edges)),
      metricCell("embeddings", countText(memory.embeddings)),
      metricCell("summaries", countText(memory.summaries)),
      metricCell("上次整理", stampText(memory.lastDreamAt)),
    ],
  })
  const sideBox = el("div", "observe-memory-side")
  sideBox.append(side)
  const row = el("div", "observe-memory-row")
  row.append(chartBlock(() => neverSpec(memory)), sideBox)
  return [row]
}

function dreamParts(dreams) {
  if (dreams === null) return []
  const recent = dreams.recent.slice(0, OBSERVE_DREAM_LIMIT)
  const stats = metricRow({
    cells: [
      metricCell("做梦", countText(dreams.totalRuns)),
      metricCell("失败率", ratioText(dreams.failureRate)),
      metricCell("连续失败", countText(dreams.consecutiveFailures)),
      metricCell("批次", dreams.batchScale === null ? DASH : `${countText(dreams.batchScale)}%`),
      metricCell("重试", stampText(dreams.retryAfter)),
    ],
  })
  const chart = recent.length === 0 ? [] : [chartBlock((width) => dreamSpec(recent, width))]
  return [stats, ...chart]
}

function renderMemory(memory) {
  fill(els.observeRing, memory === null ? [] : memoryParts(memory))
  fill(els.observeDreams, memory === null ? [] : dreamParts(memory.dreams))
}

function jobDirParts(dirs) {
  if (dirs === null) return []
  const total = numberOf(dirs.totalBytes)
  const unrecorded = numberOf(dirs.unrecordedBytes)
  const preLedger = numberOf(dirs.preLedgerBytes)
  const known = total !== null && unrecorded !== null && preLedger !== null
  const recorded = known ? Math.max(0, total - unrecorded - preLedger) : null
  const bar = stackedBar({
    segments: [
      { tone: "b", percent: sharePercent(preLedger, total), title: `表之前的历史 ${bytesText(preLedger)}` },
      { tone: "d", percent: sharePercent(unrecorded, total), title: `表之后没记录 ${bytesText(unrecorded)}` },
      { tone: "c", percent: sharePercent(recorded, total), title: `有记录 ${bytesText(recorded)}` },
    ],
  })
  const since = dirs.ledgerStart === null ? "" : ` （表始于 ${stampText(dirs.ledgerStart)}）`
  const title = `历史 ${countText(dirs.preLedger)} 个 ${bytesText(preLedger)} · 可疑 ${countText(dirs.unrecorded)} 个 ${bytesText(unrecorded)} · 共 ${countText(dirs.total)} 个 ${bytesText(total)}${since}`
  const legend = legendOf([
    { tone: "b", name: "表之前", value: bytesText(preLedger) },
    { tone: "d", name: "没记录", value: bytesText(unrecorded) },
    { tone: "c", name: "有记录", value: bytesText(recorded) },
  ])
  const counts = metricRow({ cells: [metricCell("历史", countText(dirs.preLedger)), metricCell("可疑", countText(dirs.unrecorded)), metricCell("共", countText(dirs.total))] })
  return [dataRow({ label: "job 目录", value: `${bytesText(preLedger)} / ${bytesText(total)}`, visual: bar, title }), legend, counts]
}

function diskParts(disk) {
  if (disk === null) return []
  const entries = DISK_FIELDS.map(([name, field]) => ({ name, bytes: numberOf(disk[field]) }))
  entries.sort((left, right) => (right.bytes ?? 0) - (left.bytes ?? 0))
  let peak = 0
  for (const entry of entries) peak = Math.max(peak, entry.bytes ?? 0)
  return entries.map((entry, index) =>
    dataRow({
      label: entry.name,
      value: bytesText(entry.bytes),
      labelSize: "mid",
      visual: fillBar({ percent: entry.bytes === null ? 0 : Math.max(2, Math.round(spanPercent(entry.bytes, peak))), tone: index === 0 ? "accent" : undefined }),
    }),
  )
}

function workerParts(workers) {
  if (workers === null) return []
  const bar = stackedBar({
    segments: [
      { tone: "a", percent: sharePercent(workers.succeeded, workers.total), title: `成功 ${countText(workers.succeeded)}` },
      { tone: "b", percent: sharePercent(workers.failed, workers.total), title: `失败 ${countText(workers.failed)}` },
      { tone: "c", percent: sharePercent(workers.timedOut, workers.total), title: `超时 ${countText(workers.timedOut)}` },
      { tone: "d", percent: sharePercent(workers.killed, workers.total), title: `杀掉 ${countText(workers.killed)}` },
    ],
  })
  const legend = legendOf([
    { tone: "a", name: "成功", value: countText(workers.succeeded) },
    { tone: "b", name: "失败", value: countText(workers.failed) },
    { tone: "c", name: "超时", value: countText(workers.timedOut) },
    { tone: "d", name: "杀掉", value: countText(workers.killed) },
  ])
  const numbers = metricRow({
    cells: [metricCell("在跑", countText(workers.running)), metricCell("排队", countText(workers.queued)), metricCell("成功率", ratioText(workers.successRate)), metricCell("超时率", ratioText(workers.timeoutRate))],
  })
  return [dataRow({ label: "worker", value: countText(workers.total), visual: bar, title: "成功 / 失败 / 超时 / 杀掉" }), legend, numbers]
}

function gitParts(git, threshold) {
  if (git === null) return []
  const limit = numberOf(threshold) ?? OBSERVE_DEFAULT_WORKTREE_THRESHOLD
  return [
    dataRow({
      label: "worktree",
      value: `${countText(git.worktrees)} / ${countText(limit)}`,
      visual: meterBar({ percent: sharePercent(git.worktrees, limit) }),
      title: `self ${countText(git.selfBranches)} · worker ${countText(git.workerBranches)} · 未提交 ${countText(git.pendingEdits)}`,
    }),
  ]
}

function auditParts(audit) {
  if (audit === null) return []
  const bar = stackedBar({
    segments: [
      { tone: "a", percent: sharePercent(audit.audited, audit.totalMerges), title: `已审 ${countText(audit.audited)}` },
      { tone: "c", percent: sharePercent(audit.unaudited, audit.totalMerges), title: `未审 ${countText(audit.unaudited)}` },
    ],
  })
  const legend = legendOf([
    { tone: "a", name: "已审", value: countText(audit.audited) },
    { tone: "c", name: "未审", value: countText(audit.unaudited) },
  ])
  return [dataRow({ label: "合并审计", value: ratioText(audit.coverageRatio), visual: bar, dot: audit.ok ? "ok" : "warn" }), legend]
}

function renderCache(queue) {
  if (!els.observeCache) return
  if (queue === null) {
    els.observeCache.replaceChildren(el("span", "observe-cache-text is-mono", DASH))
  } else {
    const dot = dotOf(queue.stale ? "warn" : "ok")
    dot.title = queue.stale ? "缓存已过期" : "缓存新鲜"
    els.observeCache.replaceChildren(dot, el("span", "observe-cache-text is-mono", `缓存 ${stampText(queue.cachedAt)}`))
  }
  if (els.observeRecalc) els.observeRecalc.hidden = queue === null || queue.stale !== true
}

function renderQueue(queue, verdict) {
  renderCache(queue)
  if (els.observeQueueError) {
    els.observeQueueError.textContent = queue === null || queue.error === null ? "" : `队列读不到：${queue.error}`
    els.observeQueueError.hidden = queue === null || queue.error === null
  }
  fill(els.observeQueue, queue === null ? [] : jobDirParts(queue.jobsDirs))
  fill(els.observeStorage, queue === null ? [] : diskParts(queue.disk))
  fill(els.observeWorkers, queue === null ? [] : workerParts(queue.workers))
  fill(els.observeGit, queue === null ? [] : gitParts(queue.git, thresholdOf(verdict, "git.worktrees", OBSERVE_DEFAULT_WORKTREE_THRESHOLD)))
  fill(els.observeAudit, queue === null ? [] : auditParts(queue.mergeAudit))
}

function anomalyParts(anomalies) {
  return tileGrid({
    items: anomalies.counts.map((entry) => ({
      value: countText(entry.count),
      label: entry.label,
      note: agoText(entry.lastAt),
      muted: (numberOf(entry.count) ?? 0) <= 0,
      detail: entry.sample,
      title: `${entry.label} ${countText(entry.count)} 次 · ${agoText(entry.lastAt)}`,
    })),
  })
}

function renderAnomalies(anomalies) {
  if (els.observeWindow) {
    const truncated = anomalies !== null && anomalies.truncated
    els.observeWindow.hidden = !truncated
    if (truncated) {
      const lines = [`自 ${stampText(anomalies.window.from)} 至 ${stampText(anomalies.window.to)}`]
      els.observeWindow.replaceChildren(fold({ label: "窗口被截断", lines }))
    } else {
      els.observeWindow.replaceChildren()
    }
  }
  fill(els.observeAnomalies, anomalies === null ? [] : [anomalyParts(anomalies)])
}

function renderObserve() {
  if (!els.observeVerdict || typeof document === "undefined") return
  const data = observeView.data
  if (els.observeStamp) {
    els.observeStamp.textContent = data === null ? DASH : `生成 ${stampText(data.generatedAt)} · 近 ${countText(data.days)} 天`
  }
  renderCost(data === null ? null : data.cost)
  renderVerdict(data === null ? null : data.verdict)
  renderScheduler(data === null ? null : data.scheduler)
  renderLatency(data === null ? null : data.latency, data === null ? null : data.verdict)
  renderMemory(data === null ? null : data.memory)
  renderQueue(data === null ? null : data.queue, data === null ? null : data.verdict)
  renderAnomalies(data === null ? null : data.anomalies)
  flushCharts()
  if (els.observeEmpty) els.observeEmpty.hidden = observeView.loaded || observeView.error
  if (els.observeError) els.observeError.hidden = !observeView.error
}

let observeBusy = false
let observeWired = false
let observeTimer = 0

async function refreshObserve(options) {
  if (observeBusy) return false
  observeBusy = true
  try {
    const fresh = options === true || (objectOf(options) !== null && options.fresh === true)
    const payload = await request(fresh ? `${OBSERVE_API}${OBSERVE_FRESH_QUERY}` : OBSERVE_API)
    const data = readObserve(payload)
    if (data === null) {
      observeView.error = true
      renderObserve()
      return false
    }
    observeView.data = data
    observeView.loaded = true
    observeView.error = false
    renderObserve()
    return true
  } catch {
    observeView.error = true
    renderObserve()
    return false
  } finally {
    observeBusy = false
  }
}

function ensureObserveWired() {
  if (observeWired || typeof document === "undefined") return
  observeWired = true
  if (els.observeRecalc && typeof els.observeRecalc.addEventListener === "function") {
    els.observeRecalc.addEventListener("click", () => void refreshObserve({ fresh: true }))
  }
}

export function startObserve() {
  ensureObserveWired()
  stopObserve()
  if (typeof window !== "undefined" && typeof window.setInterval === "function") {
    observeTimer = window.setInterval(() => void refreshObserve(false), OBSERVE_POLL_MS)
  }
  void refreshObserve(false)
  return true
}

export function stopObserve() {
  if (observeTimer === 0) return false
  if (typeof window !== "undefined" && typeof window.clearInterval === "function") window.clearInterval(observeTimer)
  observeTimer = 0
  return true
}

export {
  OBSERVE_API,
  OBSERVE_FRESH_QUERY,
  OBSERVE_POLL_MS,
  OBSERVE_SLOW_LIMIT,
  OBSERVE_DREAM_LIMIT,
  OBSERVE_LEVELS,
  OBSERVE_KNOWN_BAD,
  observeView,
  readObserve,
  renderObserve,
  refreshObserve,
  ensureObserveWired,
}
