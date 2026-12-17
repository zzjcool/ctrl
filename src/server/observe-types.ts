import type { CompactionMetricsView } from "../memory/compaction-metrics.ts"
import type { CompactionStatusView } from "../memory/compaction-status.ts"

export const OBSERVE_PATH = "/api/observe"

export const OBSERVE_COST_PATH = "/api/observe/cost"

export const OBSERVE_DEFAULT_DAYS = 14

export const OBSERVE_MAX_DAYS = 90

export const OBSERVE_QUEUE_TTL_MS = 5 * 60 * 1000

export type ObserveVerdictLevel = "ok" | "warn" | "fail"

export type ObserveDirection = "above" | "below"

export interface ObserveUsageBucket {
  calls: number
  promptTokens: number
  completionTokens: number
  cachedTokens: number
  ms: number | null
}

export interface ObserveVerdictItem {
  metric: string
  label: string
  value: number | null
  threshold: number
  direction: ObserveDirection
  breached: boolean
  detail: string
  since: string | null
  knownBad: string | null
}

export interface ObserveVerdict {
  level: ObserveVerdictLevel
  items: ObserveVerdictItem[]
}

export interface ObserveCostDay {
  date: string
  calls: number
  promptTokens: number
  completionTokens: number
  cachedTokens: number
}

export interface ObserveCostKind extends ObserveUsageBucket {
  kind: string
  cacheHitRate: number | null
}

export interface ObserveCost {
  today: ObserveUsageBucket
  yesterday: ObserveUsageBucket | null
  avg7d: ObserveUsageBucket | null
  todayBillableTokens: number
  days: ObserveCostDay[]
  byKind: ObserveCostKind[]
  notes: string[]
}

export type ObserveCostRange = "5m" | "15m" | "1h" | "today" | "7d" | "30d" | "6h" | "24h"

export type ObserveCostBreakdown = "none" | "kind"

export interface ObserveCostPricing {
  currency: "USD"
  unitTokens: number
  inputPerMillion: number
  outputPerMillion: number
  cachedPerMillion: number
  estimated: true
}

export interface ObserveCostEntry {
  kind: string
  calls: number
  promptTokens: number
  completionTokens: number
  cachedTokens: number
  tokens: number
  trafficTokens: number
  costUsd: number
  ms: number
  speedTps: number | null
  ttftMs: number | null
  ttftSamples: number
}

export interface ObserveCostBucket extends ObserveCostEntry {
  ts: number
  at: string
  label: string
  kinds: ObserveCostEntry[]
}

export interface ObserveCostAgentKind extends ObserveUsageBucket {
  agentKind: string
  cacheHitRate: number | null
  costUsd: number
}

export interface ObserveCostSeries {
  generatedAt: string
  range: ObserveCostRange
  bucket: string
  bucketMs: number
  from: string
  to: string
  timeZone: string
  breakdown: ObserveCostBreakdown
  pricing: ObserveCostPricing
  totals: ObserveCostEntry
  byKind: ObserveCostEntry[]
  byAgentKind: ObserveCostAgentKind[]
  buckets: ObserveCostBucket[]
  notes: string[]
}

export interface ObservePump {
  enabled: boolean
  ready: number
  pumpable: number
  pumped: number
  workersStarted: number
  backoffFailures: number
  wakesToday: number
  wakeCap: number
  lastReason: string | null
  lastReasonAt: number | null
}

export interface ObserveHeartbeat {
  blocked: boolean
  lastError: string | null
  lastCheckAt: string | null
  lastDispatchAt: string | null
  lastTickAt: string | null
  lastSettleAt: string | null
  lastSkipReason: string | null
}

export interface ObserveSchedulerSection {
  paused: boolean
  reason: string | null
  budget: number | null
  todayTokens: number
  todayBillableTokens: number
  ticksBySource: Record<string, number>
  skipped: Record<string, number>
  countersSince: number
  lastTickAt: number | null
  lastSkipReason: string | null
  suppressed: number
  pump: ObservePump
  heartbeat: ObserveHeartbeat
}

export interface ObserveLoopLag {
  enabled: boolean
  samples: number
  p50Ms: number | null
  p95Ms: number | null
  p99Ms: number | null
  maxMs: number | null
  over200: number
  blockedCount: number
  lastBlockedAt: string | null
}

export interface ObserveSlowOp {
  op: string
  count: number
  totalMs: number
  avgMs: number
  maxMs: number
  lastMs: number
  lastAt: string | null
}

export interface ObserveSlowOps {
  enabled: boolean
  thresholdMs: number
  total: number
  ops: ObserveSlowOp[]
}

export interface ObserveReadBucket {
  reads: number
  rows: number
  ms: number
  sqlMs: number
}

export interface ObserveEventReads {
  uptimeMs: number
  incremental: boolean
  hit: ObserveReadBucket
  full: ObserveReadBucket
  incr: ObserveReadBucket
  window: ObserveReadBucket
}

export interface ObserveLatency {
  loopLag: ObserveLoopLag
  slowOps: ObserveSlowOps
  eventReads: ObserveEventReads
}

export interface ObserveMemorySection {
  memories: number | null
  raw: number | null
  edges: number
  summaries: number
  compaction: CompactionStatusView
  metrics: CompactionMetricsView | null
}

export interface ObserveQueueWorkers {
  total: number
  succeeded: number
  failed: number
  timedOut: number
  killed: number
  running: number
  queued: number
  successRate: number | null
  timeoutRate: number | null
}

export interface ObserveJobsDirs {
  total: number
  orphan: number
  totalBytes: number
  orphanBytes: number
  unrecorded: number
  unrecordedBytes: number
  preLedger: number
  preLedgerBytes: number
  ledgerStart: string | null
}

export interface ObserveQueueGit {
  worktrees: number
  selfBranches: number
  workerBranches: number
  pendingEdits: number
}

export interface ObserveDisk {
  memoryDbBytes: number
  storeSqliteBytes: number
  eventsJsonlBytes: number
  jobsBytes: number
  worktreesBytes: number
}

export interface ObserveQueueSection {
  cachedAt: string | null
  stale: boolean
  workers: ObserveQueueWorkers
  jobsDirs: ObserveJobsDirs
  git: ObserveQueueGit
  disk: ObserveDisk
  error: string | null
}

export interface ObserveAnomalyCount {
  key: string
  label: string
  count: number
  lastAt: string | null
  sample: string | null
}

export interface ObserveAnomalyWindow {
  from: string
  to: string
}

export interface ObserveAnomalies {
  window: ObserveAnomalyWindow
  truncated: boolean
  counts: ObserveAnomalyCount[]
}

export interface ObserveInboxLoop {
  pending: number | null
  limit: number | null
  consumedSeq: number | null
  rejected429: number | null
  coalescedBatches: number | null
}

export interface ObserveSteerLoop {
  steered: number | null
  fallback: number | null
  failed: number | null
}

export interface ObserveFocusEngineLoop {
  ready: number | null
  oldestReadyWaitMs: number | null
  relays: number | null
  leaseReclaimed: number | null
  guardrailTrips: number | null
}

export interface ObserveLoops {
  inbox: ObserveInboxLoop
  steer: ObserveSteerLoop
  focusEngine: ObserveFocusEngineLoop
}

export interface ObserveFocusRuntimeStates {
  active: number
  waitingHuman: number
  done: number
  dropped: number
}

export interface ObserveFocusRuntimeDaemon {
  alive: boolean
  pid: number | null
  socketPath: string
  socketPresent: boolean
  pidFilePresent: boolean
}

export interface ObserveFocusRuntime extends ObserveFocusRuntimeStates {
  daemon: ObserveFocusRuntimeDaemon
}

export const OBSERVE_SECTION_KEYS = [
  "verdict",
  "cost",
  "scheduler",
  "latency",
  "memory",
  "queue",
  "loops",
  "focusRuntime",
  "anomalies",
] as const

export type ObserveSectionKey = (typeof OBSERVE_SECTION_KEYS)[number]

export interface ObserveReport {
  generatedAt: string
  days: number
  verdict: ObserveVerdict
  cost: ObserveCost
  scheduler: ObserveSchedulerSection
  latency: ObserveLatency
  memory: ObserveMemorySection
  queue: ObserveQueueSection
  loops: ObserveLoops
  focusRuntime: ObserveFocusRuntime
  anomalies: ObserveAnomalies
}

export type ObserveSectionsReport = Pick<ObserveReport, "generatedAt" | "days"> &
  Partial<Pick<ObserveReport, ObserveSectionKey>>

export function emptyLoops(): ObserveLoops {
  return {
    inbox: { pending: null, limit: null, consumedSeq: null, rejected429: null, coalescedBatches: null },
    steer: { steered: null, fallback: null, failed: null },
    focusEngine: { ready: null, oldestReadyWaitMs: null, relays: null, leaseReclaimed: null, guardrailTrips: null },
  }
}

export function emptyQueueWorkers(): ObserveQueueWorkers {
  return {
    total: 0,
    succeeded: 0,
    failed: 0,
    timedOut: 0,
    killed: 0,
    running: 0,
    queued: 0,
    successRate: null,
    timeoutRate: null,
  }
}

export function emptyJobsDirs(): ObserveJobsDirs {
  return {
    total: 0,
    orphan: 0,
    totalBytes: 0,
    orphanBytes: 0,
    unrecorded: 0,
    unrecordedBytes: 0,
    preLedger: 0,
    preLedgerBytes: 0,
    ledgerStart: null,
  }
}

export function emptyQueueGit(): ObserveQueueGit {
  return { worktrees: 0, selfBranches: 0, workerBranches: 0, pendingEdits: 0 }
}

export function emptyDisk(): ObserveDisk {
  return {
    memoryDbBytes: 0,
    storeSqliteBytes: 0,
    eventsJsonlBytes: 0,
    jobsBytes: 0,
    worktreesBytes: 0,
  }
}
