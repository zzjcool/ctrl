import { t, onLocaleChange } from "./i18n.js"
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
let READ_NAMES = { hit: t("observe.cache-hit"), full: t("observe.full-reload"), incr: t("observe.incremental-read"), window: t("observe.windowed-read") }
onLocaleChange(() => { READ_NAMES = { hit: t("observe.cache-hit"), full: t("observe.full-reload"), incr: t("observe.incremental-read"), window: t("observe.windowed-read") } })
let OP_NAMES = { "turn.total": t("observe.full-turn"), "turn.ttfb": t("observe.time-to-first-token-2"), "turn.tool": t("observe.tool-call"), "turn.sse": t("observe.streaming"), "turn.context": t("observe.assemble-context"), "turn.request": t("observe.build-request"), "turn.append": t("observe.append-events"), "memories.search": t("observe.memory-retrieval"), "memories.select": t("observe.full-memory-table"), "recall.select": t("observe.history-search"), "recall.scan": t("observe.history-scan"), "recall.hydrate": t("observe.history-backfill"), "focus.list": t("observe.focus-item-list"), "focus.schedulable": t("observe.schedulable-focus-items"), "focus.children": t("observe.focus-parent-child"), "proposals.list": t("observe.proposal-list"), "snapshot.session": t("observe.session-snapshot"), "snapshot.window": t("observe.window-snapshot"), "snapshot.resume": t("observe.resume-position"), "session.meta": t("observe.session-metadata"), "session.append": t("observe.session-write") }
onLocaleChange(() => { OP_NAMES = { "turn.total": t("observe.full-turn"), "turn.ttfb": t("observe.time-to-first-token-2"), "turn.tool": t("observe.tool-call"), "turn.sse": t("observe.streaming"), "turn.context": t("observe.assemble-context"), "turn.request": t("observe.build-request"), "turn.append": t("observe.append-events"), "memories.search": t("observe.memory-retrieval"), "memories.select": t("observe.full-memory-table"), "recall.select": t("observe.history-search"), "recall.scan": t("observe.history-scan"), "recall.hydrate": t("observe.history-backfill"), "focus.list": t("observe.focus-item-list"), "focus.schedulable": t("observe.schedulable-focus-items"), "focus.children": t("observe.focus-parent-child"), "proposals.list": t("observe.proposal-list"), "snapshot.session": t("observe.session-snapshot"), "snapshot.window": t("observe.window-snapshot"), "snapshot.resume": t("observe.resume-position"), "session.meta": t("observe.session-metadata"), "session.append": t("observe.session-write") } })
let DISK_FIELDS = [["memory.db", "memoryDbBytes", true], ["store.sqlite", "storeSqliteBytes", true], ["events.jsonl", "eventsJsonlBytes", true], [t("observe.job-storage"), "jobsBytes"], [t("observe.worktree-usage"), "worktreesBytes"]]
onLocaleChange(() => { DISK_FIELDS = [["memory.db", "memoryDbBytes", true], ["store.sqlite", "storeSqliteBytes", true], ["events.jsonl", "eventsJsonlBytes", true], [t("observe.job-storage"), "jobsBytes"], [t("observe.worktree-usage"), "worktreesBytes"]] })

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
    { label: t("observe.samples"), value: countText(lag.samples) },
    { label: t("observe.over-200ms"), value: t("focus.0-items-2", [countText(lag.over200)]) },
    { label: t("focus.blocked"), value: t("charts.0-calls", [countText(lag.blockedCount)]) },
  ])
  return [chartBlock(() => lagSpec(lag, limit)), meta]
}

function opRow(op) {
  const row = el("div", "observe-op")
  row.append(el("span", "observe-op-name", opNameOf(op.op)), el("span", "observe-op-figures is-mono", t("observe.avg-0-max-1-2-calls", [millisText(op.avgMs), millisText(op.maxMs), countText(op.count)])))
  return row
}

function opDetail(slow) {
  const lines = slow.ops.map((op) => t("observe.0-last-1-2", [opNameOf(op.op), millisText(op.lastMs), stampText(op.lastAt)]))
  return lines.length === 0 ? [] : [fold({ label: t("observe.latest-per-item"), lines })]
}

function opParts(slow) {
  if (slow === null) return []
  const ops = slow.ops
    .slice()
    .sort((left, right) => (numberOf(right.avgMs) ?? 0) - (numberOf(left.avgMs) ?? 0))
    .slice(0, OBSERVE_SLOW_LIMIT)
  const meta = sayLine([
    { label: t("observe.slow-operation-threshold"), value: millisText(slow.thresholdMs) },
    { label: t("observe.over-threshold"), value: t("charts.0-calls", [countText(slow.total)]) },
  ])
  return [meta, uiList({ rows: ops.map(opRow) }), ...opDetail(slow)]
}

function readDetail(reads) {
  const lines = []
  for (const name of Object.keys(READ_NAMES)) {
    const bucket = reads[name]
    if (bucket === null) continue
    lines.push(t("observe.0-1-calls-2-rows-3-sql-4", [READ_NAMES[name], countText(bucket.reads), countText(bucket.rows), millisText(bucket.ms), millisText(bucket.sqlMs)]))
  }
  return lines.length === 0 ? [] : [fold({ label: t("observe.raw-counts"), lines })]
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
    const reads = entry.bucket === null ? "" : t("observe.0-times", [countText(entry.bucket.reads)])
    return dataRow({ label: READ_NAMES[entry.name], value: entry.each === null ? DASH : t("observe.0-call-1", [millisText(entry.each), reads]), visual: bar, focus: entry.name === "full" })
  })
  const meta = sayLine([
    { label: t("observe.event-reads"), value: reads.incremental ? t("observe.incremental-read") : t("observe.full-reload") },
    { label: t("observe.uptime"), value: millisText(reads.uptimeMs) },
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
      { tone: "b", percent: sharePercent(preLedger, total), title: t("observe.pre-ledger-history-0", [bytesText(preLedger)]) },
      { tone: "d", percent: sharePercent(unrecorded, total), title: t("observe.not-recorded-after-table-0", [bytesText(unrecorded)]) },
      { tone: "c", percent: sharePercent(recorded, total), title: t("observe.recorded-0", [bytesText(recorded)]) },
    ],
  })
  const legend = legendOf([
    { tone: "b", name: t("observe.before-table"), value: bytesText(preLedger) },
    { tone: "d", name: t("observe.not-recorded"), value: bytesText(unrecorded) },
    { tone: "c", name: t("observe.recorded"), value: bytesText(recorded) },
  ])
  const counts = sayLine([
    { label: t("memory.history"), value: countText(dirs.preLedger) },
    { label: t("observe.suspicious"), value: countText(dirs.unrecorded) },
    { label: t("observe.total"), value: t("observe.0", [countText(dirs.total)]) },
  ])
  const parts = [dataRow({ label: t("observe.task-directory"), value: `${bytesText(preLedger)} / ${bytesText(total)}`, visual: bar }), legend, counts]
  if (dirs.ledgerStart !== null) parts.push(el("p", "observe-say", t("observe.table-starts-at-0", [stampText(dirs.ledgerStart)])))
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
      { tone: "a", percent: sharePercent(workers.succeeded, workers.total), title: t("observe.0-succeeded", [countText(workers.succeeded)]) },
      { tone: "b", percent: sharePercent(workers.failed, workers.total), title: t("observe.failed-0", [countText(workers.failed)]) },
      { tone: "c", percent: sharePercent(workers.timedOut, workers.total), title: t("observe.timed-out-0", [countText(workers.timedOut)]) },
      { tone: "d", percent: sharePercent(workers.killed, workers.total), title: t("observe.killed-0", [countText(workers.killed)]) },
    ],
  })
  const legend = legendOf([
    { tone: "a", name: t("machines.success"), value: countText(workers.succeeded) },
    { tone: "b", name: t("tools.failed"), value: countText(workers.failed) },
    { tone: "c", name: t("observe.timeouts"), value: countText(workers.timedOut) },
    { tone: "d", name: t("observe.killed"), value: countText(workers.killed) },
  ])
  const numbers = sayLine([
    { label: t("focus.running"), value: countText(workers.running) },
    { label: t("job.queue"), value: countText(workers.queued) },
    { label: t("observe.success-rate"), value: ratioText(workers.successRate) },
    { label: t("observe.timeout-rate"), value: ratioText(workers.timeoutRate) },
  ])
  return [dataRow({ label: t("observe.subtask-worker"), labelSize: "mid", value: countText(workers.total), visual: bar, title: t("observe.succeeded-failed-timed-out-killed") }), legend, numbers]
}

function gitParts(git, threshold) {
  if (git === null) return []
  const limit = numberOf(threshold) ?? OBSERVE_DEFAULT_WORKTREE_THRESHOLD
  const lines = [t("observe.own-0-worker-1-2-uncommitted", [countText(git.selfBranches), countText(git.workerBranches), countText(git.pendingEdits)])]
  return [
    dataRow({
      label: t("observe.worktree"),
      value: `${countText(git.worktrees)} / ${countText(limit)}`,
      visual: meterBar({ percent: sharePercent(git.worktrees, limit) }),
    }),
    fold({ label: t("observe.branch"), lines }),
  ]
}

function renderCache(queue) {
  if (!els.observeCache) return
  if (queue === null) {
    els.observeCache.replaceChildren(el("span", "observe-cache-text is-mono", DASH))
  } else {
    const state = queue.stale ? t("observe.cache-stale") : t("observe.cache-fresh")
    const age = agoText(queue.cachedAt)
    els.observeCache.replaceChildren(dotOf(queue.stale ? "warn" : "ok"), el("span", "observe-cache-text", age === DASH ? state : `${state} · ${age}`))
  }
  if (els.observeRecalc) els.observeRecalc.hidden = queue === null || queue.stale !== true
}

function renderQueue(queue, verdict) {
  renderCache(queue)
  if (els.observeQueueError) {
    els.observeQueueError.textContent = queue === null || queue.error === null ? "" : t("observe.failed-to-load-queue-data-0", [queue.error])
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
      title: t("observe.0-1-calls-2", [entry.label, countText(entry.count), agoText(entry.lastAt)]),
    })),
  })
}

function renderAnomalies(anomalies) {
  if (els.observeWindow) {
    const truncated = anomalies !== null && anomalies.truncated
    els.observeWindow.hidden = !truncated
    if (truncated) {
      const lines = [t("observe.from-0-to-1", [stampText(anomalies.window.from), stampText(anomalies.window.to)])]
      els.observeWindow.replaceChildren(fold({ label: t("observe.window-truncated"), lines }))
    } else {
      els.observeWindow.replaceChildren()
    }
  }
  fill(els.observeAnomalies, anomalies === null ? [] : [anomalyParts(anomalies)])
}

export { OBSERVE_SLOW_LIMIT, renderLatency, renderQueue, renderAnomalies }
