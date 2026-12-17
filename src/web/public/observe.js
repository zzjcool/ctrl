import { els, state } from "./store.js"
import { el, fill } from "./web-utils.js"
import { numberOf } from "./time-format.js"
import { request } from "./api.js"
import { DASH, countText, tokenText, bytesText, millisText, ratioText, stampText, epochText, agoText, sharePercent, spanPercent, formatMetric, metricKindOf, metricUnitOf, metricPairText } from "./format.js"
import { levelOf, dotOf, stackedBar, fillBar, meterBar, dataRow, statCard, tileGrid, fold, metricRow, uiList } from "./ui.js"
import { chartBlock, flushCharts, legendOf, daySpec, kindsSpec, lagSpec } from "./charts.js"
import { objectOf, readObserve } from "./observe-read.js"
import { renderMemory, sayLine } from "./observe-memory.js"
import { loopsParts } from "./observe-loop-view.js"
import { fillObserveSkeleton } from "./observe-skeleton.js"
import { skeletonLine } from "./skeleton.js"
import { HOST_API, HOST_POLL_MS, hostView, readHost, renderHost, refreshHost, setHostRange, startHostLive, stopHostLive } from "./observe-host.js"
import { renderCostChart, setCostRange, setCostSeriesHandler } from "./observe-cost-chart.js"
import { observeRangeState, renderObserveRange, setObserveRangeHandler, syncObserveRange } from "./observe-range.js"

const OFFSET_ZONE = /^[+-]\d{2}(:?\d{2}){0,2}$/
const OBSERVE_API = "/api/v1/observe"
const OBSERVE_FRESH_QUERY = "?fresh=1"
const OBSERVE_POLL_MS = 30_000
const OBSERVE_SLOW_LIMIT = 8
const OBSERVE_DEFAULT_LAG_THRESHOLD = 200
const OBSERVE_DEFAULT_WORKTREE_THRESHOLD = 6
const OBSERVE_LEVELS = { ok: "正常", warn: "注意", fail: "失败" }
const OBSERVE_KNOWN_BAD = "指标本身有问题"
const USAGE_PARTS = [{ tone: "a", name: "输入 prompt", field: "promptTokens" }, { tone: "b", name: "输出 completion", field: "completionTokens" }]
const HELP_LABEL = "说明"
const TOKEN_HELP_LINES = ["输入 prompt：发给模型的内容，含对话历史、指令、工具定义", "输出 completion：模型生成的内容"]
const HIT_NAME = "今日缓存命中率"
const HIT_NOTE = "输入中从服务商缓存读到的部分：不用重算，通常便宜得多"
const BUDGET_NAME = "预算"
const BUDGET_HELP = "怎么算的"
const BUDGET_SCOPE = "口径：只统计调度器（kind=scheduler）这一类的计费 token，缓存部分按服务商折算。"
const BUDGET_EFFECT = "后果：超过上限后调度器暂停派单，直到重置。"
const BUDGET_RESET = "重置：每天按本地日期零点重新计数。"
const TREND_NAME = "词元 token"
const TREND_SLOTS = ["今天", "昨天", "近 7 天均值"]
const TREND_VERSUS = "今天 vs 7 日均值"
const TREND_VERSUS_NOTE = "输入与输出的今天、昨天与近 7 天均值，最后一列是今天占近 7 天均值的比例"
const TICK_NAMES = { turn: "回合", job: "任务", focus: "聚焦项", proposal: "提案", ticker: "定时轮" }
const SKIP_NAMES = { turnRunning: "回合占用", jobRunning: "任务占用", overBudget: "超预算", cooldown: "冷却中", other: "其他" }
const READ_NAMES = { hit: "缓存命中", full: "全量重读", incr: "增量补读", window: "按窗口读" }
const OP_NAMES = { "turn.total": "整轮", "turn.ttfb": "首字延迟", "turn.tool": "工具调用", "turn.sse": "流式传输", "turn.context": "组装上下文", "turn.request": "打包请求", "turn.append": "写入事件", "memories.search": "记忆检索", "memories.select": "记忆全表", "recall.select": "历史检索", "recall.scan": "历史扫描", "recall.hydrate": "历史补全", "focus.list": "聚焦项列表", "focus.schedulable": "可调度聚焦项", "focus.children": "聚焦项父子", "proposals.list": "提案列表", "snapshot.session": "会话快照", "snapshot.window": "窗口快照", "snapshot.resume": "续读位置", "session.meta": "会话元信息", "session.append": "会话写入" }
const REASON_NAMES = { "no-ready": "没有就绪项", "agent-in-progress": "agent 正在跑", "turn-running": "回合没结束", "already-pumping": "已经在泵", cooldown: "冷却中", "wake-cap": "唤醒次数用满", "no-slot": "没有空位", "no-worker": "没有 worker", "dispatch-failed": "派单失败", "all-exhausted": "全部用尽", "backed-off": "退避中", "quota-blocked": "配额挡住", "idle-disabled": "空闲跳过", "scheduler-recent": "调度器刚跑过", "no-event": "没有新事件", "idle-below-threshold": "空闲不够久", "no-work": "没有可做的事", "over-budget": "超预算", "over-daily-cap": "超每日上限", "start-failed": "启动失败", error: "出错", budget: "当天计费预算用完", "daily token budget is spent": "当天计费预算用完" }
const MARGIN_NEAR = 0.2
const DISK_FIELDS = [["memory.db", "memoryDbBytes", true], ["store.sqlite", "storeSqliteBytes", true], ["events.jsonl", "eventsJsonlBytes", true], ["任务占用", "jobsBytes"], ["工作树占用", "worktreesBytes"]]

const observeView = { data: null, loaded: false, error: false }
const observeCostTrend = { range: null, days: [], kinds: [] }
const OBSERVE_ERROR_TEXT = "观测拉不到：后端可能还没接上。"

function metricCell(name, value) { return statCard({ label: name, value, inline: true }) }

function reasonOf(value) {
  return value === null ? "" : REASON_NAMES[value] ?? value
}

function opNameOf(op) {
  const name = OP_NAMES[op]
  return op === "" ? DASH : name === undefined ? op : `${name} ${op}`
}

function namedEntries(entries, names) {
  return entries.map((entry) => ({ ...entry, key: names[entry.key] ?? entry.key }))
}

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

function renderCostTrend(cost) { fill(els.observeChart, dayPart(cost)); fill(els.observeKinds, kindsPart(cost)) }

function applyCostSeries(range, series) {
  if (range !== observeRangeState.key) return
  observeCostTrend.range = range
  observeCostTrend.days = series.buckets.map((bucket) => ({
    date: String(bucket.label ?? ""),
    calls: bucket.calls,
    promptTokens: bucket.promptTokens,
    completionTokens: bucket.completionTokens,
    cachedTokens: bucket.cachedTokens,
  }))
  observeCostTrend.kinds = series.byKind.map((entry) => ({ ...entry, cacheHitRate: cacheRate(entry) }))
  renderCostTrend(observeView.data === null ? null : observeView.data.cost)
  flushCharts()
}

function onObserveRangeChange(key) {
  observeCostTrend.range = null
  observeCostTrend.days = []
  observeCostTrend.kinds = []
  setHostRange(key, true)
  setCostRange(key, true)
  renderCostTrend(observeView.data === null ? null : observeView.data.cost)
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
    item.append(el("span", "observe-dist-key", entry.key), el("span", "observe-dist-count is-mono", countText(entry.count)))
    list.append(item)
  }
  row.append(list)
  return row
}

function funnelParts(pump) {
  if (pump === null) return []
  const broken = pump.ready !== null && pump.ready > 0 && pump.pumpable === 0
  const steps = [
    { key: "就绪", count: pump.ready },
    { key: "可泵", count: pump.pumpable, level: broken ? "fail" : undefined },
    { key: "已泵", count: pump.pumped },
    { key: "已起 worker", count: pump.workersStarted },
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
  const parts = [
    sayLine([
      { label: "开关", value: pump.enabled ? "已开" : "已关" },
      { label: "调度", value: scheduler.paused ? "已暂停" : "运行中" },
    ]),
    sayLine([
      { label: "连续失败", value: countText(pump.backoffFailures) },
      { label: "今日唤醒", value: `${countText(pump.wakesToday)} / ${countText(pump.wakeCap)}` },
    ]),
  ]
  const lines = []
  if (scheduler.paused) lines.push(`暂停原因：${reasonOf(scheduler.reason)}`)
  if (pump.lastReason !== null) lines.push(`上次原因：${reasonOf(pump.lastReason)} · ${stampText(pump.lastReasonAt)}`)
  if (scheduler.lastSkipReason !== null) lines.push(`上次跳过：${SKIP_NAMES[scheduler.lastSkipReason] ?? scheduler.lastSkipReason}`)
  if (lines.length > 0) parts.push(fold({ label: "原因", lines }))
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
  if (raw !== null && raw !== spent) lines.push(`不计费口径的今天 ${countText(raw)}（含缓存命中，比计费口径多）；已抑制日志 ${countText(scheduler.suppressed)} 条`)
  return [
    say,
    meterBar({ percent: capped ? sharePercent(spent, limit) : 0, tone: over ? "fail" : undefined }),
    fold({ label: BUDGET_HELP, className: "observe-help", lines }),
  ]
}

function heartbeatParts(heartbeat) {
  if (heartbeat === null) return []
  const row = el("div", heartbeat.blocked ? "observe-heart is-blocked" : "observe-heart")
  row.append(dotOf(heartbeat.blocked ? "fail" : "ok"), el("span", "observe-heart-name", "心跳"), el("span", "observe-heart-value", heartbeat.blocked ? "卡住" : "正常"))
  const lines = []
  if (heartbeat.lastError !== null) lines.push(`上次错误：${heartbeat.lastError}`)
  if (heartbeat.lastSkipReason !== null) lines.push(`上次跳过：${reasonOf(heartbeat.lastSkipReason)}`)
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
        metricCell("上次调度轮", epochText(scheduler.lastTickAt)),
        metricCell("计数起点", epochText(scheduler.countersSince)),
        metricCell("心跳检查", beatAt("lastCheckAt")),
        metricCell("心跳派单", beatAt("lastDispatchAt")),
        metricCell("心跳结算", beatAt("lastSettleAt")),
      ],
    }),
  ]
}

function renderLoops(loops) { fill(els.observeLoops, loopsParts(loops)) }

function renderScheduler(scheduler) {
  fill(els.observeFunnel, funnelParts(scheduler === null ? null : scheduler.pump))
  if (els.observePumpFlag) {
    const flag = scheduler === null ? null : pumpFlagText(scheduler.pump)
    els.observePumpFlag.textContent = flag === null ? "" : flag
    els.observePumpFlag.hidden = flag === null
  }
  fill(els.observeBudget, budgetParts(scheduler))
  fill(els.observeTicks, scheduler === null ? [] : [distributionPart("调度轮次", namedEntries(scheduler.ticks, TICK_NAMES))])
  fill(els.observeSkipped, scheduler === null ? [] : [distributionPart("跳过", namedEntries(scheduler.skipped, SKIP_NAMES))])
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
  const meta = sayLine([
    { label: "采样数", value: countText(lag.samples) },
    { label: "200ms 以上", value: `${countText(lag.over200)} 条` },
    { label: "阻塞", value: `${countText(lag.blockedCount)} 次` },
  ])
  return [chartBlock(() => lagSpec(lag, limit)), meta]
}

function opRow(op) {
  const row = el("div", "observe-op")
  row.append(el("span", "observe-op-name", opNameOf(op.op)), el("span", "observe-op-figures is-mono", `均 ${millisText(op.avgMs)} · 最大 ${millisText(op.maxMs)} · ${countText(op.count)} 次`))
  return row
}

function opDetail(slow) {
  const lines = slow.ops.map((op) => `${opNameOf(op.op)}：最近 ${millisText(op.lastMs)} · ${stampText(op.lastAt)}`)
  return lines.length === 0 ? [] : [fold({ label: "每项最近一次", lines })]
}

function opParts(slow) {
  if (slow === null) return []
  const ops = slow.ops
    .slice()
    .sort((left, right) => (numberOf(right.avgMs) ?? 0) - (numberOf(left.avgMs) ?? 0))
    .slice(0, OBSERVE_SLOW_LIMIT)
  const meta = sayLine([
    { label: "慢操作阈值", value: millisText(slow.thresholdMs) },
    { label: "超阈值", value: `${countText(slow.total)} 次` },
  ])
  return [meta, uiList({ rows: ops.map(opRow) }), ...opDetail(slow)]
}

function readDetail(reads) {
  const lines = []
  for (const name of Object.keys(READ_NAMES)) {
    const bucket = reads[name]
    if (bucket === null) continue
    lines.push(`${READ_NAMES[name]}：${countText(bucket.reads)} 次 · ${countText(bucket.rows)} 行 · ${millisText(bucket.ms)} · SQL ${millisText(bucket.sqlMs)}`)
  }
  return lines.length === 0 ? [] : [fold({ label: "原始计数", lines })]
}

function readParts(reads) {
  if (reads === null) return []
  const order = ["hit", "full", "incr", "window"]
  const buckets = order.map((name) => {
    const bucket = reads[name]
    const count = bucket === null ? null : numberOf(bucket.reads)
    const ms = bucket === null ? null : numberOf(bucket.ms)
    return { name, bucket, each: count !== null && count > 0 && ms !== null ? ms / count : null }
  })
  let peak = 0
  for (const entry of buckets) if (entry.each !== null && entry.each > peak) peak = entry.each
  const rows = buckets.map((entry) => {
    const bar = fillBar({ percent: entry.each === null ? 0 : Math.round(spanPercent(entry.each, peak)), size: "thin" })
    const reads = entry.bucket === null ? "" : ` · ${countText(entry.bucket.reads)} 次`
    return dataRow({ label: READ_NAMES[entry.name], value: entry.each === null ? DASH : `${millisText(entry.each)}/次${reads}`, visual: bar, focus: entry.name === "full" })
  })
  const meta = sayLine([
    { label: "事件读取", value: reads.incremental ? "增量补读" : "全量重读" },
    { label: "已运行", value: millisText(reads.uptimeMs) },
  ])
  return [meta, uiList({ rows }), ...readDetail(reads)]
}

function renderLatency(latency, verdict) {
  const lagThreshold = thresholdOf(verdict, "loopLag.p99Ms", OBSERVE_DEFAULT_LAG_THRESHOLD)
  fill(els.observeLag, latency === null ? [] : lagParts(latency.loopLag, lagThreshold))
  fill(els.observeSlow, latency === null ? [] : opParts(latency.slowOps))
  fill(els.observeReads, latency === null ? [] : readParts(latency.eventReads))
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
  const legend = legendOf([
    { tone: "b", name: "表之前", value: bytesText(preLedger) },
    { tone: "d", name: "没记录", value: bytesText(unrecorded) },
    { tone: "c", name: "有记录", value: bytesText(recorded) },
  ])
  const counts = sayLine([
    { label: "历史", value: countText(dirs.preLedger) },
    { label: "可疑", value: countText(dirs.unrecorded) },
    { label: "共", value: `${countText(dirs.total)} 个` },
  ])
  const parts = [dataRow({ label: "任务目录", value: `${bytesText(preLedger)} / ${bytesText(total)}`, visual: bar }), legend, counts]
  if (dirs.ledgerStart !== null) parts.push(el("p", "observe-say", `表始于 ${stampText(dirs.ledgerStart)}`))
  return parts
}

function diskParts(disk) {
  if (disk === null) return []
  const entries = DISK_FIELDS.map(([name, field, file]) => ({ name, bytes: numberOf(disk[field]), file: file === true }))
  entries.sort((left, right) => (right.bytes ?? 0) - (left.bytes ?? 0))
  let peak = 0
  for (const entry of entries) peak = Math.max(peak, entry.bytes ?? 0)
  return entries.map((entry, index) => {
    const row = dataRow({ label: entry.name, value: bytesText(entry.bytes), labelSize: "mid", visual: fillBar({ percent: entry.bytes === null ? 0 : Math.max(2, Math.round(spanPercent(entry.bytes, peak))), tone: index === 0 ? "accent" : undefined }) })
    if (entry.file) row.dataset.file = "true"
    return row
  })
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
  const numbers = sayLine([
    { label: "在跑", value: countText(workers.running) },
    { label: "排队", value: countText(workers.queued) },
    { label: "成功率", value: ratioText(workers.successRate) },
    { label: "超时率", value: ratioText(workers.timeoutRate) },
  ])
  return [dataRow({ label: "子任务 worker", labelSize: "mid", value: countText(workers.total), visual: bar, title: "成功 / 失败 / 超时 / 杀掉" }), legend, numbers]
}

function gitParts(git, threshold) {
  if (git === null) return []
  const limit = numberOf(threshold) ?? OBSERVE_DEFAULT_WORKTREE_THRESHOLD
  const lines = [`自己的 ${countText(git.selfBranches)} 个 · worker 的 ${countText(git.workerBranches)} 个 · 未提交 ${countText(git.pendingEdits)} 处`]
  return [
    dataRow({
      label: "工作树",
      value: `${countText(git.worktrees)} / ${countText(limit)}`,
      visual: meterBar({ percent: sharePercent(git.worktrees, limit) }),
    }),
    fold({ label: "分支", lines }),
  ]
}

function renderCache(queue) {
  if (!els.observeCache) return
  if (queue === null) {
    els.observeCache.replaceChildren(el("span", "observe-cache-text is-mono", DASH))
  } else {
    const state = queue.stale ? "缓存过期" : "缓存新鲜"
    const age = agoText(queue.cachedAt)
    els.observeCache.replaceChildren(dotOf(queue.stale ? "warn" : "ok"), el("span", "observe-cache-text", age === DASH ? state : `${state} · ${age}`))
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

function observeRetryButton() {
  const retry = el("button", "ui-retry", "重试")
  retry.type = "button"
  retry.addEventListener("click", () => {
    observeView.error = false
    renderObserve()
    void refreshObserve(false)
  })
  return retry
}

function renderObserveLoading() {
  renderHost(null)
  renderCost(null)
  renderVerdict(null)
  renderScheduler(null)
  renderLoops(null)
  renderLatency(null, null)
  renderMemory(null)
  renderQueue(null, null)
  renderAnomalies(null)
  fill(els.observeHit, [dataRow({ label: HIT_NAME, labelSize: "long", value: DASH, visual: skeletonLine() })])
  if (els.observeHit) els.observeHit.hidden = false
  fillObserveSkeleton()
}

function renderObserve() {
  if (!els.observeVerdict || typeof document === "undefined") return
  const loading = !observeView.loaded && !observeView.error
  if (loading) renderObserveLoading()
  else {
    const data = observeView.data
    if (els.observeStamp) {
      els.observeStamp.textContent = data === null ? DASH : `生成 ${stampText(data.generatedAt)} · 近 ${countText(data.days)} 天`
    }
    renderCost(data === null ? null : data.cost)
    renderVerdict(data === null ? null : data.verdict)
    renderScheduler(data === null ? null : data.scheduler)
    renderLoops(data === null ? null : data.loops)
    renderLatency(data === null ? null : data.latency, data === null ? null : data.verdict)
    renderMemory(data === null ? null : data.memory)
    renderQueue(data === null ? null : data.queue, data === null ? null : data.verdict)
    renderAnomalies(data === null ? null : data.anomalies)
    flushCharts()
  }
  if (els.observeEmpty) els.observeEmpty.hidden = !(observeView.loaded && !observeView.error && observeView.data === null)
  if (els.observeError) els.observeError.hidden = !observeView.error
  if (els.observeError && observeView.error) els.observeError.replaceChildren(el("span", null, OBSERVE_ERROR_TEXT), observeRetryButton())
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
  renderObserveRange()
  syncObserveRange()
  setObserveRangeHandler(onObserveRangeChange)
  setCostSeriesHandler(applyCostSeries)
  if (els.observeRecalc && typeof els.observeRecalc.addEventListener === "function") els.observeRecalc.addEventListener("click", () => void refreshObserve({ fresh: true }))
}

setObserveRangeHandler(onObserveRangeChange)
setCostSeriesHandler(applyCostSeries)

export function startObserve() {
  ensureObserveWired()
  stopObserve()
  if (typeof window !== "undefined" && typeof window.setInterval === "function") {
    observeTimer = window.setInterval(() => void refreshObserve(false), OBSERVE_POLL_MS)
  }
  startHostLive()
  renderObserve()
  void refreshObserve(false)
  return true
}

export function stopObserve() {
  const running = observeTimer !== 0
  if (running && typeof window !== "undefined" && typeof window.clearInterval === "function") {
    window.clearInterval(observeTimer)
  }
  observeTimer = 0
  stopHostLive()
  return running
}

export {
  OBSERVE_API,
  OBSERVE_FRESH_QUERY,
  OBSERVE_POLL_MS,
  HOST_API,
  HOST_POLL_MS,
  hostView,
  readHost,
  renderHost,
  refreshHost,
  startHostLive,
  stopHostLive,
  OBSERVE_SLOW_LIMIT,
  OBSERVE_LEVELS,
  OBSERVE_KNOWN_BAD,
  observeView,
  readObserve,
  renderObserve,
  refreshObserve,
  ensureObserveWired,
}
