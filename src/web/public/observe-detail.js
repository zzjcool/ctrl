import { els } from "./store.js"
import { el, fill } from "./web-utils.js"
import { numberOf } from "./time-format.js"
import { DASH, countText, bytesText, millisText, ratioText, stampText, agoText, sharePercent, spanPercent } from "./format.js"
import { dotOf, stackedBar, fillBar, meterBar, dataRow, tileGrid, fold, uiList } from "./ui.js"
import { chartBlock, lagSpec, legendOf } from "./charts.js"
import { sayLine } from "./observe-memory.js"

const OBSERVE_SLOW_LIMIT = 8
const OBSERVE_DEFAULT_LAG_THRESHOLD = 500
const OBSERVE_DEFAULT_WORKTREE_THRESHOLD = 10
const READ_NAMES = { hit: "缓存命中", full: "全量重读", incr: "增量补读", window: "按窗口读" }
const OP_NAMES = { "turn.total": "整轮", "turn.ttfb": "首字延迟", "turn.tool": "工具调用", "turn.sse": "流式传输", "turn.context": "组装上下文", "turn.request": "打包请求", "turn.append": "写入事件", "memories.search": "记忆检索", "memories.select": "记忆全表", "recall.select": "历史检索", "recall.scan": "历史扫描", "recall.hydrate": "历史补全", "focus.list": "聚焦项列表", "focus.schedulable": "可调度聚焦项", "focus.children": "聚焦项父子", "proposals.list": "提案列表", "snapshot.session": "会话快照", "snapshot.window": "窗口快照", "snapshot.resume": "续读位置", "session.meta": "会话元信息", "session.append": "会话写入" }
const DISK_FIELDS = [["memory.db", "memoryDbBytes", true], ["store.sqlite", "storeSqliteBytes", true], ["events.jsonl", "eventsJsonlBytes", true], ["任务占用", "jobsBytes"], ["工作树占用", "worktreesBytes"]]

function opNameOf(op) {
  const name = OP_NAMES[op]
  return op === "" ? DASH : name === undefined ? op : `${name} ${op}`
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
    els.observeQueueError.textContent = queue === null || queue.error === null ? "" : `队列数据读取失败：${queue.error}`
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

export { OBSERVE_SLOW_LIMIT, renderLatency, renderQueue, renderAnomalies }
