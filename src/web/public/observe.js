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
  tickPercent,
  metricKindOf,
  metricPairText,
} from "./observe-format.js"
import { dotOf, levelOf, stackBar, trackBar, meterRow, progressRow, statCard, distRow, funnelRow, ringOf, dreamCell, tileOf, foldOf, readRow, opRow, diskRow, miniCell, miniRow, rulerOf } from "./observe-parts.js"
import { objectOf, readObserve } from "./observe-read.js"

const OBSERVE_API = "/api/observe"
const OBSERVE_FRESH_QUERY = "?fresh=1"
const OBSERVE_POLL_MS = 30_000
const OBSERVE_SLOW_LIMIT = 8
const OBSERVE_DREAM_LIMIT = 10
const OBSERVE_DREAM_GRID = 40
const OBSERVE_DREAM_FLOOR = 4
const OBSERVE_RING_BAD = 0.5
const OBSERVE_RING_WARN = 0.2
const OBSERVE_DEFAULT_LAG_THRESHOLD = 200
const OBSERVE_DEFAULT_WORKTREE_THRESHOLD = 6
const OBSERVE_LEVELS = { ok: "正常", warn: "注意", fail: "失败" }
const OBSERVE_KNOWN_BAD = "指标本身有问题"
const DISK_FIELDS = [
  ["memory.db", "memoryDbBytes"],
  ["store.sqlite", "storeSqliteBytes"],
  ["events.jsonl", "eventsJsonlBytes"],
  ["jobs", "jobsBytes"],
  ["worktrees", "worktreesBytes"],
]
const TONES = ["a", "b", "c"]

const observeView = { data: null, loaded: false, error: false }

function fill(node, rows) {
  if (!node) return
  node.replaceChildren(...rows)
}

function listOf(className, rows) {
  const list = el("ul", className)
  for (const row of rows) list.append(row)
  return list
}

function bucketSegments(bucket) {
  if (bucket === null) return []
  const prompt = bucket.promptTokens ?? 0
  const completion = bucket.completionTokens ?? 0
  const cached = bucket.cachedTokens ?? 0
  const total = prompt + completion + cached
  return [
    { tone: "a", percent: sharePercent(prompt, total), title: `prompt ${tokenText(bucket.promptTokens)}` },
    { tone: "b", percent: sharePercent(completion, total), title: `completion ${tokenText(bucket.completionTokens)}` },
    { tone: "c", percent: sharePercent(cached, total), title: `cached ${tokenText(bucket.cachedTokens)}` },
  ]
}

function usageTitle(bucket) {
  return `${countText(bucket.calls)} 次 · prompt ${tokenText(bucket.promptTokens)} · completion ${tokenText(bucket.completionTokens)} · cached ${tokenText(bucket.cachedTokens)}`
}

function statOf(name, bucket, today) {
  if (bucket === null) return statCard({ name, value: DASH, segments: [], today })
  const card = statCard({ name, value: countText(bucket.calls), segments: bucketSegments(bucket), today })
  card.title = usageTitle(bucket)
  return card
}

function dayBars(days) {
  let peak = 0
  for (const day of days) {
    const calls = numberOf(day.calls)
    if (calls !== null && calls > peak) peak = calls
  }
  const last = days.length === 0 ? "" : days[days.length - 1].date
  return days.map((day) => {
    const bar = el("span", day.date === last ? "observe-day-bar is-today" : "observe-day-bar")
    bar.style.height = `${Math.round(spanPercent(day.calls, peak))}%`
    bar.title = `${day.date} · ${countText(day.calls)} 次 · prompt ${tokenText(day.promptTokens)} · completion ${tokenText(day.completionTokens)} · cached ${tokenText(day.cachedTokens)}`
    const item = el("li", day.date === last ? "observe-day is-today" : "observe-day")
    item.append(bar)
    return item
  })
}

function kindRows(kinds) {
  let peak = 0
  for (const entry of kinds) {
    const calls = numberOf(entry.calls)
    if (calls !== null && calls > peak) peak = calls
  }
  return kinds.map((entry) => {
    const bar = stackBar(bucketSegments(entry))
    bar.style.width = `${Math.max(2, Math.round(spanPercent(entry.calls, peak)))}%`
    bar.title = `${countText(entry.calls)} 次 · 命中 ${ratioText(entry.cacheHitRate)} · prompt ${tokenText(entry.promptTokens)} · completion ${tokenText(entry.completionTokens)} · cached ${tokenText(entry.cachedTokens)}`
    const row = el("li", "observe-kind")
    row.append(el("span", "observe-kind-name", entry.kind === "" ? DASH : entry.kind), bar, el("span", "observe-kind-value is-mono", countText(entry.calls)))
    return row
  })
}

function rowLevel(item) {
  if (item.breached) return "fail"
  if (item.knownBad !== null) return "warn"
  return "ok"
}

function checkRow(item) {
  const row = el("li", item.breached ? "observe-check is-breached" : "observe-check")
  row.dataset.metric = item.metric
  row.dataset.level = item.breached ? "breached" : "within"
  if (item.knownBad !== null) row.dataset.known = "bad"
  row.append(
    dotOf(rowLevel(item)),
    el("span", "observe-check-name", item.label),
    trackBar(item.direction, tickPercent(item.value, item.threshold)),
    el("span", "observe-check-value is-mono", metricPairText(item.value, item.threshold, metricKindOf(item.metric))),
  )
  const lines = []
  if (item.detail !== null) lines.push(item.detail)
  if (item.since !== null) lines.push(`自 ${stampText(item.since)}`)
  if (item.knownBad !== null) lines.push(`${OBSERVE_KNOWN_BAD}：${item.knownBad}`)
  if (lines.length > 0 && (item.breached || item.knownBad !== null)) {
    row.append(foldOf({ label: "展开", className: "observe-more", lines }))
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

function renderCost(cost) {
  const cards = cost === null ? [] : [statOf("今天", cost.today, true), statOf("昨天", cost.yesterday, false), statOf("近 7 天均值", cost.avg7d, false)]
  fill(els.observeCost, cards)
  fill(els.observeDays, cost === null ? [] : dayBars(cost.days))
  fill(els.observeKinds, cost === null ? [] : kindRows(cost.byKind))
  fill(els.observeNotes, cost === null ? [] : cost.notes.map((note) => el("li", "observe-note", note)))
}

function distributionShape(entries) {
  const live = entries.filter((entry) => (entry.count ?? 0) > 0)
  let total = 0
  for (const entry of entries) total += entry.count ?? 0
  const segments = live.map((entry, index) => ({
    tone: TONES[index % TONES.length],
    percent: sharePercent(entry.count, total),
    title: `${entry.key} ${countText(entry.count)}`,
  }))
  const summary = live.map((entry) => `${entry.key} ${countText(entry.count)}`).join(" · ")
  return { total, segments, summary }
}

function distributionRow(name, entries) {
  const shape = distributionShape(entries)
  return distRow({ name, segments: shape.segments, value: countText(shape.total), title: shape.summary })
}

function funnelParts(pump) {
  if (pump === null) return []
  const ready = pump.ready
  const steps = [
    ["ready", pump.ready],
    ["pumpable", pump.pumpable],
    ["pumped", pump.pumped],
    ["workersStarted", pump.workersStarted],
  ]
  let peak = 0
  for (const [, value] of steps) peak = Math.max(peak, value ?? 0)
  if (peak <= 0) peak = 1
  const broken = ready !== null && ready > 0 && pump.pumpable === 0
  return steps.map(([name, value], index) =>
    funnelRow({ name, value: countText(value), percent: Math.round(spanPercent(value, peak)), cut: broken && index === 1 }),
  )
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
    miniCell("泵", pump.enabled ? "开" : "关"),
    miniCell("暂停", scheduler.paused ? "是" : "否"),
    miniCell("连续失败", countText(pump.backoffFailures)),
    miniCell("今日唤醒", `${countText(pump.wakesToday)} / ${countText(pump.wakeCap)}`),
  ]
  if (scheduler.reason !== null) cells[1].title = scheduler.reason
  const parts = [miniRow(cells, "observe-mini")]
  const lines = []
  if (pump.lastReason !== null) lines.push(`${pump.lastReason} · ${stampText(pump.lastReasonAt)}`)
  if (scheduler.lastSkipReason !== null) lines.push(`跳过：${scheduler.lastSkipReason}`)
  if (lines.length > 0) parts.push(foldOf({ label: "上次原因", lines }))
  return parts
}

function budgetParts(scheduler) {
  if (scheduler === null) return []
  return [
    progressRow({
      name: "预算",
      value: `${tokenText(scheduler.todayTokens)} / ${tokenText(scheduler.budget)}`,
      fill: sharePercent(scheduler.todayTokens, scheduler.budget),
      title: `计费 ${tokenText(scheduler.todayBillableTokens)} · 已抑制 ${countText(scheduler.suppressed)}`,
    }),
  ]
}

function heartbeatParts(heartbeat) {
  if (heartbeat === null) return []
  const row = el("div", heartbeat.blocked ? "observe-heart is-blocked" : "observe-heart")
  row.append(dotOf(heartbeat.blocked ? "fail" : "ok"), el("span", "observe-heart-name", "心跳"), el("span", "observe-heart-value", heartbeat.blocked ? "卡住" : "通"))
  const lines = []
  if (heartbeat.lastError !== null) lines.push(`上次错误：${heartbeat.lastError}`)
  if (heartbeat.lastSkipReason !== null) lines.push(`上次跳过：${heartbeat.lastSkipReason}`)
  if (lines.length > 0) row.append(foldOf({ label: "详情", className: "observe-more", lines }))
  return [row]
}

function clockParts(scheduler) {
  if (scheduler === null) return []
  const beat = scheduler.heartbeat
  const beatAt = (name) => (beat === null ? DASH : stampText(beat[name]))
  return [
    miniRow(
      [
        miniCell("上次 tick", epochText(scheduler.lastTickAt)),
        miniCell("计数起点", epochText(scheduler.countersSince)),
        miniCell("检查", beatAt("lastCheckAt")),
        miniCell("派单", beatAt("lastDispatchAt")),
        miniCell("tick", beatAt("lastTickAt")),
        miniCell("结算", beatAt("lastSettleAt")),
      ],
      "observe-clock",
    ),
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
  fill(els.observeTicks, scheduler === null ? [] : [distributionRow("tick", scheduler.ticks)])
  fill(els.observeSkipped, scheduler === null ? [] : [distributionRow("跳过", scheduler.skipped)])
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

function markPercents(values, scale) {
  const marks = []
  for (const value of values) {
    const amount = numberOf(value)
    if (amount === null) continue
    marks.push(Math.round((amount / scale) * 1000) / 10)
  }
  return marks
}

function lagParts(lag, threshold) {
  if (lag === null) return []
  const limit = numberOf(threshold) ?? OBSERVE_DEFAULT_LAG_THRESHOLD
  let peak = limit
  for (const value of [lag.p50Ms, lag.p95Ms, lag.p99Ms, lag.maxMs]) {
    const amount = numberOf(value)
    if (amount !== null && amount > peak) peak = amount
  }
  const scale = peak <= 0 ? 1 : peak * 1.04
  const ruler = rulerOf({ marks: markPercents([lag.p50Ms, lag.p95Ms, lag.p99Ms, lag.maxMs], scale), threshold: Math.round((limit / scale) * 1000) / 10 })
  const legend = miniRow(
    [
      miniCell("p50", millisText(lag.p50Ms)),
      miniCell("p95", millisText(lag.p95Ms)),
      miniCell("p99", millisText(lag.p99Ms)),
      miniCell("max", millisText(lag.maxMs)),
      miniCell("阈值", millisText(limit)),
    ],
    "observe-mini",
  )
  const meta = miniRow(
    [
      miniCell("采样", countText(lag.samples)),
      miniCell("超 200ms", countText(lag.over200)),
      miniCell("阻塞", countText(lag.blockedCount)),
    ],
    "observe-mini",
  )
  return [ruler, legend, meta]
}

function opParts(slow) {
  if (slow === null) return []
  const ops = slow.ops.slice().sort((left, right) => (numberOf(right.avgMs) ?? 0) - (numberOf(left.avgMs) ?? 0)).slice(0, OBSERVE_SLOW_LIMIT)
  let peak = 0
  for (const op of ops) {
    peak = Math.max(peak, numberOf(op.avgMs) ?? 0, numberOf(op.maxMs) ?? 0)
  }
  const rows = ops.map((op) =>
    opRow({
      name: op.op === "" ? DASH : op.op,
      avgPercent: Math.max(2, Math.round(spanPercent(op.avgMs, peak))),
      maxPercent: Math.max(4, Math.round(spanPercent(op.maxMs, peak))),
      value: millisText(op.avgMs),
      title: `${countText(op.count)} 次 · 均 ${millisText(op.avgMs)} · 最大 ${millisText(op.maxMs)} · 最近 ${millisText(op.lastMs)} · ${stampText(op.lastAt)}`,
    }),
  )
  const meta = miniRow([miniCell("阈值", millisText(slow.thresholdMs)), miniCell("共", countText(slow.total))], "observe-mini")
  return [meta, listOf("observe-ops", rows)]
}

function readParts(reads) {
  if (reads === null) return []
  const order = [
    ["hit", reads.hit],
    ["full", reads.full],
    ["incr", reads.incr],
    ["window", reads.window],
  ]
  let peakReads = 0
  let peakMs = 0
  for (const [, bucket] of order) {
    if (bucket === null) continue
    peakReads = Math.max(peakReads, numberOf(bucket.reads) ?? 0)
    peakMs = Math.max(peakMs, numberOf(bucket.ms) ?? 0)
  }
  const rows = order.map(([name, bucket]) => {
    const focus = name === "full"
    if (bucket === null) return readRow({ name, readsPercent: 0, msPercent: 0, value: DASH, focus })
    const count = numberOf(bucket.reads) ?? 0
    const perRead = count > 0 ? (numberOf(bucket.ms) ?? 0) / count : null
    return readRow({
      name,
      readsPercent: Math.max(2, Math.round(spanPercent(bucket.reads, peakReads))),
      msPercent: Math.max(2, Math.round(spanPercent(bucket.ms, peakMs))),
      value: perRead === null ? DASH : `${millisText(perRead)}/次`,
      focus,
      title: `${countText(bucket.reads)} 次 · rows ${countText(bucket.rows)} · ${millisText(bucket.ms)} · sql ${millisText(bucket.sqlMs)}`,
    })
  })
  const meta = miniRow([miniCell("读法", reads.incremental ? "增量" : "全量"), miniCell("uptime", millisText(reads.uptimeMs))], "observe-mini")
  return [meta, listOf("observe-reads-list", rows)]
}

function renderLatency(latency, verdict) {
  const lagThreshold = thresholdOf(verdict, "loopLag.p99Ms", OBSERVE_DEFAULT_LAG_THRESHOLD)
  fill(els.observeLag, latency === null ? [] : lagParts(latency.loopLag, lagThreshold))
  fill(els.observeSlow, latency === null ? [] : opParts(latency.slowOps))
  fill(els.observeReads, latency === null ? [] : readParts(latency.eventReads))
}

function ringLevel(ratio) {
  const amount = numberOf(ratio)
  if (amount === null) return "none"
  if (amount >= OBSERVE_RING_BAD) return "fail"
  if (amount >= OBSERVE_RING_WARN) return "warn"
  return "ok"
}

function memoryParts(memory) {
  if (memory === null) return []
  const ratio = numberOf(memory.neverRecalledRatio)
  const cell = el("div", "observe-ring-cell")
  cell.append(
    ringOf({ arc: ratio === null ? 0 : Math.round(ratio * 1000) / 10, value: ratioText(memory.neverRecalledRatio), caption: "从未进入上下文", level: ringLevel(memory.neverRecalledRatio) }),
    el("span", "observe-ring-count is-mono", `${countText(memory.neverRecalled)} / ${countText(memory.memories)}`),
  )
  const side = miniRow(
    [
      miniCell("edges", countText(memory.edges)),
      miniCell("embeddings", countText(memory.embeddings)),
      miniCell("summaries", countText(memory.summaries)),
      miniCell("上次整理", stampText(memory.lastDreamAt)),
    ],
    "observe-mini is-column",
  )
  const row = el("div", "observe-memory-row")
  row.append(cell, side)
  return [row]
}

function dreamParts(dreams) {
  if (dreams === null) return []
  const recent = dreams.recent.slice(0, OBSERVE_DREAM_LIMIT)
  let peak = 0
  for (const run of recent) peak = Math.max(peak, numberOf(run.ms) ?? 0)
  const cells = recent.map((run) => {
    const share = peak <= 0 ? 0 : ((numberOf(run.ms) ?? 0) / peak) * OBSERVE_DREAM_GRID
    return dreamCell({
      height: Math.max(OBSERVE_DREAM_FLOOR, Math.round(share)),
      fail: run.error !== null,
      title: `${stampText(run.startedAt)} · ${millisText(run.ms)} · 新增 ${countText(run.added)} · 合并 ${countText(run.merged)} · 替代 ${countText(run.superseded)} · 教训 ${countText(run.lessons)}${run.error === null ? "" : ` · ${run.error}`}`,
    })
  })
  const stats = miniRow(
    [
      miniCell("做梦", countText(dreams.totalRuns)),
      miniCell("失败率", ratioText(dreams.failureRate)),
      miniCell("连续失败", countText(dreams.consecutiveFailures)),
      miniCell("批次", dreams.batchScale === null ? DASH : `${countText(dreams.batchScale)}%`),
      miniCell("重试", stampText(dreams.retryAfter)),
    ],
    "observe-mini",
  )
  return [stats, listOf("observe-dreams", cells)]
}

function renderMemory(memory) {
  fill(els.observeRing, memory === null ? [] : memoryParts(memory))
  fill(els.observeDreams, memory === null ? [] : dreamParts(memory.dreams))
}

function dirRow(name, bar, value, dot) {
  const row = el("div", "observe-dir")
  if (dot !== undefined) row.append(dot)
  row.append(el("span", "observe-dir-name", name), bar, el("span", "observe-dir-value is-mono", value))
  return row
}

function jobDirParts(dirs) {
  if (dirs === null) return []
  const total = numberOf(dirs.totalBytes)
  const unrecorded = numberOf(dirs.unrecordedBytes)
  const preLedger = numberOf(dirs.preLedgerBytes)
  const recorded = Math.max(0, (total ?? 0) - (unrecorded ?? 0) - (preLedger ?? 0))
  const bar = stackBar([
    { tone: "b", percent: sharePercent(preLedger, total), title: `表之前的历史 ${bytesText(preLedger)}` },
    { tone: "d", percent: sharePercent(unrecorded, total), title: `表之后没记录 ${bytesText(unrecorded)}` },
    { tone: "c", percent: sharePercent(recorded, total), title: `有记录 ${bytesText(recorded)}` },
  ])
  const since = dirs.ledgerStart === null ? "" : ` （表始于 ${stampText(dirs.ledgerStart)}）`
  bar.title = `历史 ${countText(dirs.preLedger)} 个 ${bytesText(preLedger)} · 可疑 ${countText(dirs.unrecorded)} 个 ${bytesText(unrecorded)} · 共 ${countText(dirs.total)} 个 ${bytesText(total)}${since}`
  const counts = miniRow(
    [
      miniCell("历史", countText(dirs.preLedger)),
      miniCell("可疑", countText(dirs.unrecorded)),
      miniCell("共", countText(dirs.total)),
    ],
    "observe-mini",
  )
  return [dirRow("job 目录", bar, `${bytesText(preLedger)} / ${bytesText(total)}`), counts]
}

function diskParts(disk) {
  if (disk === null) return []
  const entries = DISK_FIELDS.map(([name, field]) => ({ name, bytes: numberOf(disk[field]) }))
  entries.sort((left, right) => (right.bytes ?? 0) - (left.bytes ?? 0))
  let peak = 0
  for (const entry of entries) peak = Math.max(peak, entry.bytes ?? 0)
  return entries.map((entry) =>
    diskRow({
      name: entry.name,
      percent: entry.bytes === null ? 0 : Math.max(2, Math.round(spanPercent(entry.bytes, peak))),
      value: bytesText(entry.bytes),
    }),
  )
}

function workerParts(workers) {
  if (workers === null) return []
  const bar = stackBar([
    { tone: "a", percent: sharePercent(workers.succeeded, workers.total), title: `成功 ${countText(workers.succeeded)}` },
    { tone: "b", percent: sharePercent(workers.failed, workers.total), title: `失败 ${countText(workers.failed)}` },
    { tone: "c", percent: sharePercent(workers.timedOut, workers.total), title: `超时 ${countText(workers.timedOut)}` },
    { tone: "d", percent: sharePercent(workers.killed, workers.total), title: `杀掉 ${countText(workers.killed)}` },
  ])
  bar.title = `成功 ${countText(workers.succeeded)} · 失败 ${countText(workers.failed)} · 超时 ${countText(workers.timedOut)} · 杀掉 ${countText(workers.killed)}`
  const numbers = miniRow(
    [
      miniCell("在跑", countText(workers.running)),
      miniCell("排队", countText(workers.queued)),
      miniCell("成功率", ratioText(workers.successRate)),
      miniCell("超时率", ratioText(workers.timeoutRate)),
    ],
    "observe-mini",
  )
  return [dirRow("worker", bar, countText(workers.total)), numbers]
}

function gitParts(git, threshold) {
  if (git === null) return []
  const limit = numberOf(threshold) ?? OBSERVE_DEFAULT_WORKTREE_THRESHOLD
  return [
    meterRow({
      name: "worktree",
      value: `${countText(git.worktrees)} / ${countText(limit)}`,
      fill: tickPercent(git.worktrees, limit),
      direction: "above",
      title: `self ${countText(git.selfBranches)} · worker ${countText(git.workerBranches)} · 未提交 ${countText(git.pendingEdits)}`,
    }),
  ]
}

function auditParts(audit) {
  if (audit === null) return []
  const bar = stackBar([
    { tone: "a", percent: sharePercent(audit.audited, audit.totalMerges), title: `已审 ${countText(audit.audited)}` },
    { tone: "c", percent: sharePercent(audit.unaudited, audit.totalMerges), title: `未审 ${countText(audit.unaudited)}` },
  ])
  return [dirRow("合并审计", bar, ratioText(audit.coverageRatio), dotOf(audit.ok ? "ok" : "warn"))]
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

function anomalyTiles(anomalies) {
  return anomalies.counts.map((entry) =>
    tileOf({
      count: countText(entry.count),
      label: entry.label,
      when: agoText(entry.lastAt),
      zero: (numberOf(entry.count) ?? 0) <= 0,
      sample: entry.sample,
    }),
  )
}

function renderAnomalies(anomalies) {
  if (els.observeWindow) {
    const truncated = anomalies !== null && anomalies.truncated
    els.observeWindow.hidden = !truncated
    if (truncated) {
      const lines = [`自 ${stampText(anomalies.window.from)} 至 ${stampText(anomalies.window.to)}`]
      els.observeWindow.replaceChildren(foldOf({ label: "窗口被截断", lines }))
    } else {
      els.observeWindow.replaceChildren()
    }
  }
  fill(els.observeAnomalies, anomalies === null ? [] : anomalyTiles(anomalies))
}

function renderObserve() {
  if (!els.observeVerdict || typeof document === "undefined") return
  const data = observeView.data
  if (els.observeStamp) {
    els.observeStamp.textContent = data === null ? DASH : `生成 ${stampText(data.generatedAt)} · 近 ${countText(data.days)} 天`
  }
  renderVerdict(data === null ? null : data.verdict)
  renderCost(data === null ? null : data.cost)
  renderScheduler(data === null ? null : data.scheduler)
  renderLatency(data === null ? null : data.latency, data === null ? null : data.verdict)
  renderMemory(data === null ? null : data.memory)
  renderQueue(data === null ? null : data.queue, data === null ? null : data.verdict)
  renderAnomalies(data === null ? null : data.anomalies)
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
