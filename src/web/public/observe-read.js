import { numberOf } from "./time-format.js"

const HEARTBEAT_STAMPS = ["lastCheckAt", "lastDispatchAt", "lastTickAt", "lastSettleAt"]

function stringOrNull(value) {
  if (typeof value !== "string") return null
  const text = value.trim()
  return text === "" ? null : text
}

function objectOf(value) {
  return value !== null && typeof value === "object" ? value : null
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

function readCostEntry(value) {
  const raw = objectOf(value)
  const numbers = readNumbers(value, [
    "calls",
    "promptTokens",
    "completionTokens",
    "cachedTokens",
    "tokens",
    "trafficTokens",
    "costUsd",
    "ms",
    "speedTps",
    "ttftMs",
    "ttftSamples",
  ])
  if (raw === null || numbers === null) return null
  return { kind: String(raw.kind ?? ""), ...numbers }
}

function readCostBucket(value) {
  const raw = objectOf(value)
  const entry = readCostEntry(value)
  if (raw === null || entry === null) return null
  const kinds = []
  if (Array.isArray(raw.kinds)) {
    for (const item of raw.kinds) {
      const parsed = readCostEntry(item)
      if (parsed !== null) kinds.push(parsed)
    }
  }
  const ts = typeof raw.ts === "number" && Number.isFinite(raw.ts) ? raw.ts : stringOrNull(raw.ts)
  return { ...entry, ts, at: String(raw.at ?? ""), label: String(raw.label ?? ""), kinds }
}

function readCostPricing(value) {
  const raw = objectOf(value)
  const numbers = readNumbers(value, ["unitTokens", "inputPerMillion", "outputPerMillion", "cachedPerMillion"])
  if (raw === null || numbers === null) return null
  return { currency: String(raw.currency ?? "USD"), estimated: raw.estimated === true, ...numbers }
}

function readCostSeries(payload) {
  const raw = objectOf(payload)
  if (raw === null || !Array.isArray(raw.buckets)) return null
  const range = stringOrNull(raw.range)
  if (range === null) return null
  const buckets = []
  for (const item of raw.buckets) {
    const bucket = readCostBucket(item)
    if (bucket !== null) buckets.push(bucket)
  }
  const byKind = []
  if (Array.isArray(raw.byKind)) {
    for (const item of raw.byKind) {
      const entry = readCostEntry(item)
      if (entry !== null) byKind.push(entry)
    }
  }
  return {
    generatedAt: stringOrNull(raw.generatedAt),
    range,
    bucket: stringOrNull(raw.bucket) ?? "",
    bucketMs: numberOf(raw.bucketMs),
    from: stringOrNull(raw.from),
    to: stringOrNull(raw.to),
    window: objectOf(raw.window),
    timeZone: typeof raw.timeZone === "string" ? raw.timeZone : "",
    breakdown: raw.breakdown === "kind" ? "kind" : "none",
    pricing: readCostPricing(raw.pricing),
    totals: readCostEntry(raw.totals),
    byKind,
    buckets,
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

const COMPACTION_RUN_NUMBERS = ["rounds", "opsAccepted", "opsRejected", "digested", "pendingAtStart", "tokensIn", "tokensOut"]

function readCompactionRun(value) {
  const raw = objectOf(value)
  if (raw === null) return null
  const numbers = readNumbers(raw, COMPACTION_RUN_NUMBERS)
  if (numbers === null) return null
  return {
    runId: String(raw.runId ?? ""),
    startedAt: stringOrNull(raw.startedAt),
    endedAt: stringOrNull(raw.endedAt),
    stopped: String(raw.stopped ?? ""),
    error: stringOrNull(raw.error),
    ...numbers,
  }
}

function readCompaction(value) {
  const raw = objectOf(value)
  if (raw === null) return null
  const claim = objectOf(raw.claim)
  return {
    running: raw.running === true,
    claim: claim === null ? null : { pid: numberOf(claim.pid), startedAt: stringOrNull(claim.startedAt) },
    failures: numberOf(raw.failures),
    needsAttention: raw.needsAttention === true,
    retryAfter: stringOrNull(raw.retryAfter),
    last: readCompactionRun(raw.last),
  }
}

const METRIC_RUN_NUMBERS = ["rounds", "opsAccepted", "opsRejected", "digested", "hallucinated", "charsIn", "charsOut", "tokensIn", "tokensOut"]

const METRIC_TOTAL_NUMBERS = ["runs", ...METRIC_RUN_NUMBERS]

function readMemoryChars(value) {
  return readNumbers(value, ["count", "chars"])
}

function readRawBacklog(value) {
  const numbers = readNumbers(value, ["count", "chars", "oldestAgeMs"])
  const raw = objectOf(value)
  if (numbers === null) return null
  return { ...numbers, oldestAt: stringOrNull(raw.oldestAt) }
}

function readCompactionRatio(value) {
  const numbers = readNumbers(value, ["value", "numerator", "denominator"])
  const raw = objectOf(value)
  if (numbers === null || raw === null) return null
  return { ...numbers, definition: String(raw.definition ?? "") }
}

function readRejected(value) {
  return readNumbers(value, ["visibility", "anchors", "evidence", "protected", "other", "invented", "inventedIds"])
}

function readRollbacks(value) {
  return readNumbers(value, ["total", "human", "agent", "other"])
}

function readMetricsWindow(value) {
  return readNumbers(value, ["memoryOps", "compactionRuns", "opsTrimmed"])
}

function readCompactionRunMetric(value) {
  const raw = objectOf(value)
  if (raw === null) return null
  const numbers = readNumbers(raw, METRIC_RUN_NUMBERS)
  if (numbers === null) return null
  return {
    runId: String(raw.runId ?? ""),
    startedAt: stringOrNull(raw.startedAt),
    endedAt: stringOrNull(raw.endedAt),
    stopped: String(raw.stopped ?? ""),
    ...numbers,
  }
}

function readCompactionRuns(value) {
  const raw = objectOf(value)
  if (raw === null) return null
  const recent = []
  for (const entry of Array.isArray(raw.recent) ? raw.recent : []) {
    const run = readCompactionRunMetric(entry)
    if (run !== null) recent.push(run)
  }
  return {
    count: numberOf(raw.count),
    recent,
    totals: readNumbers(raw.totals, METRIC_TOTAL_NUMBERS),
  }
}

function readMemoryMetrics(value) {
  const raw = objectOf(value)
  if (raw === null) return null
  const rawBacklog = readRawBacklog(raw.raw)
  const live = readMemoryChars(raw.live)
  const ratio = readCompactionRatio(raw.ratio)
  const rejected = readRejected(raw.rejected)
  const rollbacks = readRollbacks(raw.rollbacks)
  const runs = readCompactionRuns(raw.runs)
  const window = readMetricsWindow(raw.window)
  if (rawBacklog === null || live === null || ratio === null) return null
  if (rejected === null || rollbacks === null || runs === null || runs.totals === null) return null
  if (window === null || window.memoryOps === null || window.compactionRuns === null || window.opsTrimmed === null) return null
  return { raw: rawBacklog, live, ratio, rejected, rollbacks, runs, window }
}

function readMemory(value) {
  const raw = objectOf(value)
  const numbers = readNumbers(raw, ["memories", "raw", "edges", "summaries"])
  if (raw === null || numbers === null) return null
  return { ...numbers, compaction: readCompaction(raw.compaction), metrics: readMemoryMetrics(raw.metrics) }
}

function readJobDirNumbers(value) {
  const numbers = readNumbers(value, ["total", "orphan", "totalBytes", "orphanBytes", "unrecorded", "unrecordedBytes", "preLedger", "preLedgerBytes"])
  const raw = objectOf(value)
  if (numbers === null || raw === null) return null
  return { ledgerStart: stringOrNull(raw.ledgerStart), ...numbers }
}

function readQueue(value) {
  const raw = objectOf(value)
  if (raw === null) return null
  return {
    cachedAt: stringOrNull(raw.cachedAt),
    stale: raw.stale === true,
    error: stringOrNull(raw.error),
    workers: readNumbers(raw.workers, ["total", "succeeded", "failed", "timedOut", "killed", "running", "queued", "successRate", "timeoutRate"]),
    jobsDirs: readJobDirNumbers(raw.jobsDirs),
    git: readNumbers(raw.git, ["worktrees", "selfBranches", "workerBranches", "pendingEdits"]),
    disk: readNumbers(raw.disk, ["memoryDbBytes", "storeSqliteBytes", "eventsJsonlBytes", "jobsBytes", "worktreesBytes"]),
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

function readLoops(value) {
  const raw = objectOf(value)
  if (raw === null) return null
  const inbox = readNumbers(raw.inbox, ["pending", "limit", "consumedSeq", "rejected429", "coalescedBatches"])
  const steer = readNumbers(raw.steer, ["steered", "fallback", "failed"])
  const engine = readNumbers(raw.focusEngine, ["ready", "oldestReadyWaitMs", "relays", "leaseReclaimed", "guardrailTrips"])
  if (inbox === null || steer === null || engine === null) return null
  return { inbox, steer, focusEngine: engine }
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
    loops: readLoops(raw.loops),
    anomalies: readAnomalies(raw.anomalies),
  }
}

export {
  stringOrNull,
  objectOf,
  readNumbers,
  readUsage,
  readKinds,
  readDays,
  readNotes,
  readChecks,
  readVerdict,
  readCost,
  readCostEntry,
  readCostBucket,
  readCostPricing,
  readCostSeries,
  readDistribution,
  readPump,
  readHeartbeat,
  readScheduler,
  readLoopLag,
  readOps,
  readSlowOps,
  readReadBucket,
  readEventReads,
  readLatency,
  readMemory,
  readMemoryMetrics,
  readCompaction,
  readQueue,
  readLoops,
  readAnomalyCounts,
  readAnomalies,
  readObserve,
}
