import { els } from "./store.js"
import { el } from "./web-utils.js"
import { numberOf, toDate, absoluteTime, formatDuration } from "./time-format.js"
import { request } from "./api.js"

const OBSERVE_API = "/api/observe"
const OBSERVE_FRESH_QUERY = "?fresh=1"
const OBSERVE_POLL_MS = 30_000
const OBSERVE_SLOW_LIMIT = 8
const OBSERVE_DREAM_LIMIT = 10
const DASH = "—"
const OBSERVE_LEVELS = { ok: "正常", warn: "注意", fail: "失败" }
const OBSERVE_DIRECTIONS = { above: "越高越差", below: "越低越差" }
const OBSERVE_KNOWN_BAD = "指标本身有问题"
const OBSERVE_BYTES = [
  ["GB", 1024 ** 3],
  ["MB", 1024 ** 2],
  ["KB", 1024],
]
const HEARTBEAT_STAMPS = ["lastCheckAt", "lastDispatchAt", "lastTickAt", "lastSettleAt"]

const observeView = { data: null, loaded: false, error: false }

function stringOrNull(value) {
  if (typeof value !== "string") return null
  const text = value.trim()
  return text === "" ? null : text
}

function objectOf(value) {
  return value !== null && typeof value === "object" ? value : null
}

function shown(value) {
  return value === null || value === undefined ? DASH : String(value)
}

function count(value) {
  const amount = numberOf(value)
  if (amount === null) return DASH
  return String(Math.trunc(amount)).replace(/\B(?=(\d{3})+(?!\d))/gu, ",")
}

function tokens(value) {
  const amount = numberOf(value)
  if (amount === null) return DASH
  if (amount >= 1_000_000) return `${(amount / 1_000_000).toFixed(amount < 10_000_000 ? 1 : 0)}M`
  if (amount >= 1_000) return `${(amount / 1_000).toFixed(amount < 10_000 ? 1 : 0)}k`
  return String(Math.round(amount))
}

function figure(value) {
  const amount = numberOf(value)
  if (amount === null) return DASH
  if (Number.isInteger(amount)) return count(amount)
  return String(Math.round(amount * 100) / 100)
}

function ratioText(value) {
  const amount = numberOf(value)
  if (amount === null) return DASH
  const percent = amount * 100
  const held = percent > 100 ? 100 : percent < 0 ? 0 : percent
  return `${held.toFixed(held < 10 ? 1 : 0)}%`
}

function millis(value) {
  const amount = numberOf(value)
  if (amount === null) return DASH
  const text = formatDuration(amount)
  return text === "" ? `${Math.round(amount)}ms` : text
}

function bytes(value) {
  const amount = numberOf(value)
  if (amount === null) return DASH
  for (const [unit, size] of OBSERVE_BYTES) {
    if (amount >= size) return `${(amount / size).toFixed(1)}${unit}`
  }
  return `${Math.round(amount)}B`
}

function stamp(value) {
  const date = toDate(value)
  if (date === null) return DASH
  const text = absoluteTime(date)
  return text === "" ? DASH : text
}

function epoch(value) {
  const ms = numberOf(value)
  return ms === null ? DASH : stamp(ms)
}

function hoursBetween(from, to) {
  const start = toDate(from)
  const end = toDate(to)
  if (start === null || end === null) return null
  const hours = (end.getTime() - start.getTime()) / 3_600_000
  return Number.isFinite(hours) && hours >= 0 ? Math.round(hours * 10) / 10 : null
}

function ratioOf(part, whole) {
  const left = numberOf(part)
  const right = numberOf(whole)
  if (left === null || right === null || right === 0) return null
  return left / right
}

function readNumbers(value, names) {
  const raw = objectOf(value)
  if (raw === null) return null
  const out = {}
  for (const name of names) out[name] = numberOf(raw[name])
  return out
}

function readUsage(value) {
  return readNumbers(value, ["calls", "promptTokens", "completionTokens", "cachedTokens", "ms"])
}

function readKinds(value) {
  if (!Array.isArray(value)) return []
  const list = []
  for (const entry of value) {
    const bucket = readUsage(entry)
    if (bucket === null) continue
    list.push({ ...bucket, kind: String(entry.kind ?? ""), cacheHitRate: numberOf(entry.cacheHitRate) })
  }
  return list
}

function readDays(value) {
  if (!Array.isArray(value)) return []
  const list = []
  for (const entry of value) {
    const numbers = readNumbers(entry, ["calls", "promptTokens", "completionTokens", "cachedTokens"])
    if (numbers === null) continue
    list.push({ date: String(entry.date ?? ""), ...numbers })
  }
  return list
}

function readNotes(value) {
  if (!Array.isArray(value)) return []
  const list = []
  for (const entry of value) {
    const text = stringOrNull(entry)
    if (text !== null) list.push(text)
  }
  return list
}

function readChecks(value) {
  if (!Array.isArray(value)) return []
  const list = []
  for (const entry of value) {
    const raw = objectOf(entry)
    if (raw === null) continue
    const metric = String(raw.metric ?? "")
    const direction = raw.direction === "above" || raw.direction === "below" ? raw.direction : null
    list.push({
      metric,
      label: stringOrNull(raw.label) ?? metric,
      value: numberOf(raw.value),
      threshold: numberOf(raw.threshold),
      direction,
      breached: raw.breached === true,
      detail: stringOrNull(raw.detail),
      since: stringOrNull(raw.since),
      knownBad: stringOrNull(raw.knownBad),
    })
  }
  return list
}

function readVerdict(value) {
  const raw = objectOf(value)
  if (raw === null) return null
  const level = raw.level === "ok" || raw.level === "warn" || raw.level === "fail" ? raw.level : null
  return { level, items: readChecks(raw.items) }
}

function readCost(value) {
  const raw = objectOf(value)
  if (raw === null) return null
  return {
    today: readUsage(raw.today),
    yesterday: readUsage(raw.yesterday),
    avg7d: readUsage(raw.avg7d),
    days: readDays(raw.days),
    byKind: readKinds(raw.byKind),
    notes: readNotes(raw.notes),
  }
}

function readDistribution(value) {
  const raw = objectOf(value)
  if (raw === null) return []
  const list = []
  for (const [key, entry] of Object.entries(raw)) list.push({ key, count: numberOf(entry) })
  list.sort((left, right) => (right.count ?? -1) - (left.count ?? -1))
  return list
}

function readPump(value) {
  const numbers = readNumbers(value, ["ready", "pumpable", "pumped", "workersStarted", "backoffFailures", "wakesToday", "wakeCap", "lastReasonAt"])
  const raw = objectOf(value)
  if (numbers === null || raw === null) return null
  return { enabled: raw.enabled === true, lastReason: stringOrNull(raw.lastReason), ...numbers }
}

function readHeartbeat(value) {
  const raw = objectOf(value)
  if (raw === null) return null
  const stamps = {}
  for (const name of HEARTBEAT_STAMPS) stamps[name] = stringOrNull(raw[name])
  return {
    blocked: raw.blocked === true,
    lastError: stringOrNull(raw.lastError),
    lastSkipReason: stringOrNull(raw.lastSkipReason),
    ...stamps,
  }
}

function readScheduler(value) {
  const numbers = readNumbers(value, ["budget", "todayTokens", "todayBillableTokens", "countersSince", "lastTickAt", "suppressed"])
  const raw = objectOf(value)
  if (numbers === null || raw === null) return null
  return {
    paused: raw.paused === true,
    reason: stringOrNull(raw.reason),
    lastSkipReason: stringOrNull(raw.lastSkipReason),
    ticks: readDistribution(raw.ticksBySource),
    skipped: readDistribution(raw.skipped),
    pump: readPump(raw.pump),
    heartbeat: readHeartbeat(raw.heartbeat),
    ...numbers,
  }
}

function readLoopLag(value) {
  const numbers = readNumbers(value, ["samples", "p50Ms", "p95Ms", "p99Ms", "maxMs", "over200", "blockedCount"])
  const raw = objectOf(value)
  if (numbers === null || raw === null) return null
  return { enabled: raw.enabled === true, lastBlockedAt: stringOrNull(raw.lastBlockedAt), ...numbers }
}

function readOps(value) {
  if (!Array.isArray(value)) return []
  const list = []
  for (const entry of value) {
    const numbers = readNumbers(entry, ["count", "totalMs", "avgMs", "maxMs", "lastMs"])
    const raw = objectOf(entry)
    if (numbers === null || raw === null) continue
    list.push({ op: String(raw.op ?? ""), lastAt: stringOrNull(raw.lastAt), ...numbers })
  }
  return list
}

function readSlowOps(value) {
  const numbers = readNumbers(value, ["thresholdMs", "total"])
  const raw = objectOf(value)
  if (numbers === null || raw === null) return null
  return { enabled: raw.enabled === true, ops: readOps(raw.ops), ...numbers }
}

function readReadBucket(value) {
  return readNumbers(value, ["reads", "rows", "ms", "sqlMs"])
}

function readEventReads(value) {
  const raw = objectOf(value)
  if (raw === null) return null
  const buckets = {}
  for (const name of ["hit", "full", "incr", "window"]) buckets[name] = readReadBucket(raw[name])
  return { uptimeMs: numberOf(raw.uptimeMs), incremental: raw.incremental === true, ...buckets }
}

function readLatency(value) {
  const raw = objectOf(value)
  if (raw === null) return null
  return { loopLag: readLoopLag(raw.loopLag), slowOps: readSlowOps(raw.slowOps), eventReads: readEventReads(raw.eventReads) }
}

function readDreamRun(value) {
  const numbers = readNumbers(value, ["ms", "added", "merged", "superseded", "lessons"])
  const raw = objectOf(value)
  if (numbers === null || raw === null) return null
  return { id: String(raw.id ?? ""), startedAt: stringOrNull(raw.startedAt), error: stringOrNull(raw.error), ...numbers }
}

function readDreams(value) {
  const numbers = readNumbers(value, ["totalRuns", "failedRuns", "failureRate", "consecutiveFailures", "batchScale"])
  const raw = objectOf(value)
  if (numbers === null || raw === null) return null
  const recent = []
  for (const entry of Array.isArray(raw.recent) ? raw.recent : []) {
    const run = readDreamRun(entry)
    if (run !== null) recent.push(run)
  }
  return { retryAfter: stringOrNull(raw.retryAfter), recent, ...numbers }
}

function readMemory(value) {
  const numbers = readNumbers(value, ["memories", "neverRecalled", "neverRecalledRatio", "edges", "embeddings", "summaries"])
  const raw = objectOf(value)
  if (numbers === null || raw === null) return null
  return { lastDreamAt: stringOrNull(raw.lastDreamAt), dreams: readDreams(raw.dreams), ...numbers }
}

function readAudit(value) {
  const numbers = readNumbers(value, ["totalMerges", "audited", "unaudited", "coverageRatio"])
  const raw = objectOf(value)
  if (numbers === null || raw === null) return null
  return { ok: raw.ok === true, ...numbers }
}

function readQueue(value) {
  const raw = objectOf(value)
  if (raw === null) return null
  return {
    cachedAt: stringOrNull(raw.cachedAt),
    stale: raw.stale === true,
    error: stringOrNull(raw.error),
    workers: readNumbers(raw.workers, ["total", "succeeded", "failed", "timedOut", "killed", "running", "queued", "successRate", "timeoutRate"]),
    jobsDirs: readNumbers(raw.jobsDirs, ["total", "orphan", "totalBytes", "orphanBytes"]),
    git: readNumbers(raw.git, ["worktrees", "selfBranches", "workerBranches", "pendingEdits"]),
    disk: readNumbers(raw.disk, ["memoryDbBytes", "storeSqliteBytes", "eventsJsonlBytes", "jobsBytes", "worktreesBytes"]),
    mergeAudit: readAudit(raw.mergeAudit),
  }
}

function readAnomalyCounts(value) {
  if (!Array.isArray(value)) return []
  const list = []
  for (const entry of value) {
    const raw = objectOf(entry)
    if (raw === null) continue
    list.push({
      key: String(raw.key ?? ""),
      label: stringOrNull(raw.label) ?? String(raw.key ?? ""),
      count: numberOf(raw.count),
      lastAt: stringOrNull(raw.lastAt),
      sample: stringOrNull(raw.sample),
    })
  }
  return list
}

function readAnomalies(value) {
  const raw = objectOf(value)
  if (raw === null) return null
  const window = objectOf(raw.window)
  return {
    window: { from: window === null ? null : stringOrNull(window.from), to: window === null ? null : stringOrNull(window.to) },
    truncated: raw.truncated === true,
    counts: readAnomalyCounts(raw.counts),
  }
}

function readObserve(payload) {
  const raw = objectOf(payload)
  if (raw === null) return null
  return {
    generatedAt: stringOrNull(raw.generatedAt),
    days: numberOf(raw.days),
    verdict: readVerdict(raw.verdict),
    cost: readCost(raw.cost),
    scheduler: readScheduler(raw.scheduler),
    latency: readLatency(raw.latency),
    memory: readMemory(raw.memory),
    queue: readQueue(raw.queue),
    anomalies: readAnomalies(raw.anomalies),
  }
}

function listRow(label, value, sub) {
  const row = el("li", "observe-row")
  row.append(el("span", "observe-key", label), el("span", "observe-val is-mono", value))
  if (typeof sub === "string" && sub !== "") row.append(el("span", "observe-sub", sub))
  return row
}

function fill(node, rows) {
  if (!node) return
  node.replaceChildren(...rows)
}

function checkRow(item) {
  const row = el("li", item.breached ? "observe-check is-breached" : "observe-check")
  row.dataset.metric = item.metric
  row.dataset.level = item.breached ? "breached" : "within"
  if (item.knownBad !== null) row.dataset.known = "bad"
  row.append(el("span", "observe-key", item.label), el("span", "observe-val is-mono", `${figure(item.value)} / 阈值 ${figure(item.threshold)}`))
  row.append(el("span", "observe-sub", OBSERVE_DIRECTIONS[item.direction] ?? "方向未知"))
  if (item.detail !== null) row.append(el("span", "observe-sub", item.detail))
  if (item.since !== null) row.append(el("span", "observe-sub", `自 ${stamp(item.since)}`))
  if (item.knownBad !== null) row.append(el("span", "observe-bad", `${OBSERVE_KNOWN_BAD}：${item.knownBad}`))
  return row
}

function bucketRow(label, bucket) {
  if (bucket === null) return listRow(label, DASH)
  const sub = `prompt ${tokens(bucket.promptTokens)} · completion ${tokens(bucket.completionTokens)} · cached ${tokens(bucket.cachedTokens)} · ${millis(bucket.ms)}`
  return listRow(label, `${count(bucket.calls)} 次`, sub)
}

function dayBars(days) {
  let peak = 0
  for (const day of days) {
    const calls = numberOf(day.calls)
    if (calls !== null && calls > peak) peak = calls
  }
  const bars = []
  for (const day of days) {
    const calls = numberOf(day.calls)
    const item = el("li", "observe-day")
    const bar = el("span", calls !== null && peak > 0 && calls === peak ? "observe-bar is-peak" : "observe-bar")
    const share = calls === null || peak === 0 ? 0 : calls / peak
    bar.style.height = `${Math.round(share * 100)}%`
    item.title = `${day.date} · ${count(calls)} 次 · prompt ${tokens(day.promptTokens)} / completion ${tokens(day.completionTokens)} / cached ${tokens(day.cachedTokens)}`
    const track = el("span", "observe-track")
    track.append(bar)
    item.append(track, el("span", "observe-day-label", day.date === "" ? DASH : day.date.slice(-2)))
    bars.push(item)
  }
  return bars
}

function kindRow(entry) {
  const sub = `命中 ${ratioText(entry.cacheHitRate)} · prompt ${tokens(entry.promptTokens)} · completion ${tokens(entry.completionTokens)} · cached ${tokens(entry.cachedTokens)}`
  return listRow(entry.kind === "" ? DASH : entry.kind, `${count(entry.calls)} 次`, sub)
}

function renderVerdict(verdict) {
  const level = verdict === null ? null : verdict.level
  const label = level === null ? null : OBSERVE_LEVELS[level]
  if (els.observeVerdict) {
    els.observeVerdict.textContent = label === undefined || label === null ? DASH : label
    els.observeVerdict.dataset.level = level === null ? "none" : level
  }
  fill(els.observeChecks, verdict === null ? [] : verdict.items.map(checkRow))
}

function renderCost(cost) {
  const rows = cost === null ? [] : [bucketRow("今天", cost.today), bucketRow("昨天", cost.yesterday), bucketRow("近 7 天均值", cost.avg7d)]
  fill(els.observeCost, rows)
  fill(els.observeDays, cost === null ? [] : dayBars(cost.days))
  fill(els.observeKinds, cost === null ? [] : cost.byKind.map(kindRow))
  fill(els.observeNotes, cost === null ? [] : cost.notes.map((note) => el("li", "observe-note", note)))
}

function distributionRows(prefix, entries) {
  return entries.map((entry) => listRow(`${prefix} · ${entry.key}`, count(entry.count)))
}

function pumpRows(pump) {
  if (pump === null) return []
  return [
    listRow("泵", pump.enabled ? "开" : "关"),
    listRow("ready / pumpable", `${count(pump.ready)} / ${count(pump.pumpable)}`),
    listRow("已泵 / 起的 worker", `${count(pump.pumped)} / ${count(pump.workersStarted)}`),
    listRow("连续失败", count(pump.backoffFailures)),
    listRow("今日唤醒", `${count(pump.wakesToday)} / ${count(pump.wakeCap)}`),
    listRow("上次原因", shown(pump.lastReason), pump.lastReasonAt === null ? "" : epoch(pump.lastReasonAt)),
  ]
}

function pumpFlag(pump) {
  if (pump === null) return null
  const ready = numberOf(pump.ready)
  const pumpable = numberOf(pump.pumpable)
  if (ready === null || pumpable === null) return null
  if (ready <= 0 || pumpable !== 0) return null
  return `ready ${count(ready)} 个可跑，pumpable 0：有空闲 worker，却没有可派的活`
}

function heartbeatRows(heartbeat) {
  if (heartbeat === null) return []
  return [
    listRow("心跳", heartbeat.blocked ? "卡住" : "通"),
    listRow("上次错误", shown(heartbeat.lastError)),
    listRow("上次跳过", shown(heartbeat.lastSkipReason)),
    listRow("检查 / 派单", `${stamp(heartbeat.lastCheckAt)} / ${stamp(heartbeat.lastDispatchAt)}`),
    listRow("tick / 结算", `${stamp(heartbeat.lastTickAt)} / ${stamp(heartbeat.lastSettleAt)}`),
  ]
}

function renderScheduler(scheduler) {
  const paused = scheduler === null ? "" : scheduler.paused ? (scheduler.reason === null ? "是" : `是 · ${scheduler.reason}`) : "否"
  fill(
    els.observeScheduler,
    scheduler === null
      ? []
      : [
          listRow("暂停", paused),
          listRow("预算", `今天 ${tokens(scheduler.todayTokens)} / 上限 ${tokens(scheduler.budget)}`, `计费 ${tokens(scheduler.todayBillableTokens)}`),
          listRow("已抑制", count(scheduler.suppressed)),
          listRow("上次 tick", epoch(scheduler.lastTickAt)),
          listRow("上次跳过", shown(scheduler.lastSkipReason)),
          listRow("计数起点", epoch(scheduler.countersSince)),
        ],
  )
  fill(els.observeTicks, scheduler === null ? [] : [...distributionRows("tick", scheduler.ticks), ...distributionRows("跳过", scheduler.skipped)])
  fill(els.observePump, scheduler === null ? [] : pumpRows(scheduler.pump))
  const flag = scheduler === null ? null : pumpFlag(scheduler.pump)
  if (els.observePumpFlag) {
    els.observePumpFlag.textContent = flag === null ? "" : flag
    els.observePumpFlag.hidden = flag === null
  }
  fill(els.observeHeartbeat, scheduler === null ? [] : heartbeatRows(scheduler.heartbeat))
}

function lagRows(lag) {
  if (lag === null) return []
  return [
    listRow("loopLag", lag.enabled ? "采样中" : "未启用"),
    listRow("p50 / p95 / p99", `${millis(lag.p50Ms)} / ${millis(lag.p95Ms)} / ${millis(lag.p99Ms)}`),
    listRow("最大 / 样本", `${millis(lag.maxMs)} / ${count(lag.samples)}`),
    listRow("超 200ms", `${count(lag.over200)} 次`, `阻塞 ${count(lag.blockedCount)} 次`),
    listRow("上次阻塞", stamp(lag.lastBlockedAt)),
  ]
}

function slowRows(slow) {
  if (slow === null) return []
  const rows = [listRow("慢操作", slow.enabled ? `阈值 ${millis(slow.thresholdMs)} · 共 ${count(slow.total)} 次` : "未启用")]
  for (const op of slow.ops.slice(0, OBSERVE_SLOW_LIMIT)) {
    const sub = `${count(op.count)} 次 · 最近 ${millis(op.lastMs)} · ${stamp(op.lastAt)}`
    rows.push(listRow(op.op === "" ? DASH : op.op, `均 ${millis(op.avgMs)} · 最大 ${millis(op.maxMs)}`, sub))
  }
  return rows
}

function readRow(label, bucket) {
  if (bucket === null) return listRow(label, DASH)
  const average = ratioOf(bucket.ms, bucket.reads) === null ? null : bucket.ms / bucket.reads
  return listRow(label, `${count(bucket.reads)} 次`, `均 ${millis(average)} · rows ${count(bucket.rows)} · sql ${millis(bucket.sqlMs)}`)
}

function renderLatency(latency) {
  fill(els.observeLag, latency === null ? [] : lagRows(latency.loopLag))
  fill(els.observeSlow, latency === null ? [] : slowRows(latency.slowOps))
  const reads = latency === null ? null : latency.eventReads
  fill(
    els.observeReads,
    reads === null
      ? []
      : [
          listRow("事件读", reads.incremental ? "增量" : "全量", `uptime ${millis(reads.uptimeMs)}`),
          readRow("hit", reads.hit),
          readRow("full", reads.full),
          readRow("incr", reads.incr),
          readRow("window", reads.window),
        ],
  )
}

function memoryRows(memory) {
  if (memory === null) return []
  const rows = [
    listRow("记忆", `${count(memory.memories)} 条`, `边 ${count(memory.edges)} · embedding ${count(memory.embeddings)} · 摘要 ${count(memory.summaries)}`),
    listRow("从未回忆", ratioText(memory.neverRecalledRatio), `${count(memory.neverRecalled)} 条`),
    listRow("上次整理", stamp(memory.lastDreamAt)),
  ]
  const dreams = memory.dreams
  if (dreams === null) return rows
  rows.push(listRow("做梦", `${count(dreams.totalRuns)} 次`, `失败 ${count(dreams.failedRuns)} · 失败率 ${ratioText(dreams.failureRate)}`))
  rows.push(listRow("连续失败", count(dreams.consecutiveFailures), dreams.retryAfter === null ? "" : `重试 ${stamp(dreams.retryAfter)}`))
  if (dreams.batchScale !== null) rows.push(listRow("批次缩放", figure(dreams.batchScale)))
  for (const run of dreams.recent.slice(0, OBSERVE_DREAM_LIMIT)) {
    const sub = `新增 ${count(run.added)} · 合并 ${count(run.merged)} · 替代 ${count(run.superseded)} · 教训 ${count(run.lessons)}`
    rows.push(listRow(stamp(run.startedAt), millis(run.ms), run.error === null ? sub : `${sub} · ${run.error}`))
  }
  return rows
}

function queueRows(queue) {
  const workers = queue.workers
  if (workers === null) return []
  const spread = `成功 ${count(workers.succeeded)} · 失败 ${count(workers.failed)} · 超时 ${count(workers.timedOut)} · 杀掉 ${count(workers.killed)}`
  return [
    listRow("worker 总数", count(workers.total), spread),
    listRow("在跑 / 排队", `${count(workers.running)} / ${count(workers.queued)}`),
    listRow("成功率 / 超时率", `${ratioText(workers.successRate)} / ${ratioText(workers.timeoutRate)}`),
  ]
}

function storageRows(queue) {
  const rows = []
  const dirs = queue.jobsDirs
  if (dirs !== null) {
    rows.push(listRow("job 目录", count(dirs.total), `孤儿 ${count(dirs.orphan)} 个 · 孤儿 ${bytes(dirs.orphanBytes)} / 共 ${bytes(dirs.totalBytes)}`))
  }
  const git = queue.git
  if (git !== null) {
    rows.push(listRow("worktree", count(git.worktrees), `自带 ${count(git.selfBranches)} · worker ${count(git.workerBranches)} · 未提交 ${count(git.pendingEdits)}`))
  }
  const disk = queue.disk
  if (disk !== null) {
    rows.push(listRow("记忆库", bytes(disk.memoryDbBytes)))
    rows.push(listRow("store.sqlite", bytes(disk.storeSqliteBytes)))
    rows.push(listRow("events.jsonl", bytes(disk.eventsJsonlBytes)))
    rows.push(listRow("jobs", bytes(disk.jobsBytes)))
    rows.push(listRow("worktrees", bytes(disk.worktreesBytes)))
  }
  return rows
}

function auditRows(audit) {
  if (audit === null) return []
  const sub = `合并 ${count(audit.totalMerges)} · 已审 ${count(audit.audited)} · 未审 ${count(audit.unaudited)} · 覆盖 ${ratioText(audit.coverageRatio)}`
  return [listRow("合并审计", audit.ok ? "对齐" : "有缺口", sub)]
}

function cacheText(queue) {
  if (queue === null) return DASH
  return `缓存 ${queue.cachedAt === null ? DASH : stamp(queue.cachedAt)} · ${queue.stale ? "过期" : "新鲜"}`
}

function renderQueue(queue) {
  if (els.observeCache) els.observeCache.textContent = cacheText(queue)
  if (els.observeRecalc) els.observeRecalc.hidden = queue === null || queue.stale !== true
  if (els.observeQueueError) {
    els.observeQueueError.textContent = queue === null || queue.error === null ? "" : `队列读不到：${queue.error}`
    els.observeQueueError.hidden = queue === null || queue.error === null
  }
  fill(els.observeQueue, queue === null ? [] : queueRows(queue))
  fill(els.observeStorage, queue === null ? [] : storageRows(queue))
  fill(els.observeAudit, queue === null ? [] : auditRows(queue.mergeAudit))
}

function windowText(anomalies) {
  const from = stamp(anomalies.window.from)
  const to = stamp(anomalies.window.to)
  if (!anomalies.truncated) return `窗口 自 ${from} 至 ${to}`
  const hours = hoursBetween(anomalies.window.from, anomalies.window.to)
  return `日志只覆盖 ${hours === null ? DASH : `${hours} 小时`}，历史已被 rotate 掉 · 自 ${from} 至 ${to}`
}

function anomalyRows(anomalies) {
  if (anomalies === null) return []
  const rows = []
  for (const entry of anomalies.counts) {
    rows.push(listRow(entry.label, count(entry.count), `${stamp(entry.lastAt)}${entry.sample === null ? "" : ` · ${entry.sample}`}`))
  }
  return rows
}

function renderAnomalies(anomalies) {
  if (els.observeWindow) {
    els.observeWindow.textContent = anomalies === null ? "" : windowText(anomalies)
    els.observeWindow.hidden = anomalies === null
  }
  fill(els.observeAnomalies, anomalyRows(anomalies))
}

function renderObserve() {
  if (!els.observeVerdict || typeof document === "undefined") return
  const data = observeView.data
  if (els.observeStamp) {
    els.observeStamp.textContent = data === null ? DASH : `生成 ${stamp(data.generatedAt)} · 近 ${count(data.days)} 天`
  }
  renderVerdict(data === null ? null : data.verdict)
  renderCost(data === null ? null : data.cost)
  renderScheduler(data === null ? null : data.scheduler)
  renderLatency(data === null ? null : data.latency)
  fill(els.observeMemory, data === null ? [] : memoryRows(data.memory))
  renderQueue(data === null ? null : data.queue)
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

export { OBSERVE_API, OBSERVE_FRESH_QUERY, OBSERVE_POLL_MS, OBSERVE_SLOW_LIMIT, OBSERVE_DREAM_LIMIT, DASH, OBSERVE_LEVELS, OBSERVE_DIRECTIONS, OBSERVE_KNOWN_BAD, observeView, stringOrNull, objectOf, shown, count, tokens, figure, ratioText, millis, bytes, stamp, epoch, hoursBetween, ratioOf, readNumbers, readUsage, readKinds, readDays, readNotes, readChecks, readVerdict, readCost, readDistribution, readPump, readHeartbeat, readScheduler, readLoopLag, readOps, readSlowOps, readReadBucket, readEventReads, readLatency, readDreamRun, readDreams, readMemory, readAudit, readQueue, readAnomalyCounts, readAnomalies, readObserve, listRow, fill, checkRow, bucketRow, dayBars, kindRow, renderVerdict, renderCost, distributionRows, pumpRows, pumpFlag, heartbeatRows, renderScheduler, lagRows, slowRows, readRow, renderLatency, memoryRows, queueRows, storageRows, auditRows, cacheText, renderQueue, windowText, anomalyRows, renderAnomalies, renderObserve, observeBusy, refreshObserve, ensureObserveWired }
