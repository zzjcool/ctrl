import { els } from "./store.js"
import { el, fill } from "./web-utils.js"
import { numberOf } from "./time-format.js"
import { DASH, countText, stampText, epochText, sharePercent } from "./format.js"
import { dotOf, meterBar, metricRow, statCard, fold } from "./ui.js"
import { loopsParts } from "./observe-loop-view.js"
import { sayLine } from "./observe-memory.js"

const BUDGET_NAME = "预算"
const BUDGET_HELP = "怎么算的"
const BUDGET_SCOPE = "口径：只统计调度器（kind=scheduler）这一类的计费 token，缓存部分按服务商折算。"
const BUDGET_EFFECT = "后果：超过上限后调度器暂停派单，直到重置。"
const BUDGET_RESET = "重置：每天按本地日期零点重新计数。"
const TICK_NAMES = { turn: "回合", job: "任务", focus: "聚焦项", proposal: "提案", ticker: "定时轮" }
const SKIP_NAMES = { turnRunning: "回合占用", jobRunning: "任务占用", overBudget: "超预算", cooldown: "冷却中", other: "其他" }
const REASON_NAMES = { "no-ready": "没有就绪项", "agent-in-progress": "agent 正在跑", "turn-running": "回合没结束", "already-pumping": "已经在泵", cooldown: "冷却中", "wake-cap": "唤醒次数用满", "no-slot": "没有空位", "no-worker": "没有 worker", "dispatch-failed": "派单失败", "all-exhausted": "全部用尽", "backed-off": "退避中", "quota-blocked": "配额挡住", "idle-disabled": "空闲跳过", "scheduler-recent": "调度器刚跑过", "no-event": "没有新事件", "idle-below-threshold": "空闲不够久", "no-work": "没有可做的事", "over-budget": "超预算", "over-daily-cap": "超每日上限", "start-failed": "启动失败", error: "出错", budget: "当天计费预算用完", "daily token budget is spent": "当天计费预算用完" }

function metricCell(name, value) {
  return statCard({ label: name, value, inline: true })
}

function reasonOf(value) {
  return value === null ? "" : REASON_NAMES[value] ?? value
}

function namedEntries(entries, names) {
  return entries.map((entry) => ({ ...entry, key: names[entry.key] ?? entry.key }))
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

function renderLoops(loops) {
  fill(els.observeLoops, loopsParts(loops))
}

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

export { renderScheduler, renderLoops }
