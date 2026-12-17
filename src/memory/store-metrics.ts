import type { MemoryDb, MemoryRowData } from "./store-sqlite.ts"

export interface StoredHostSample {
  at: string
  cpu: { percent: number; cores: number } | null
  memory: { usedBytes: number; totalBytes: number; percent: number } | null
  network: { rxBytesPerSec: number; txBytesPerSec: number } | null
  process: { rssBytes: number; heapUsedBytes: number; externalBytes: number } | null
}

export const HOST_RAW_RETENTION_MS = 7 * 24 * 60 * 60 * 1_000

export const HOST_ROLLUP_RETENTION_MS = 90 * 24 * 60 * 60 * 1_000

const MINUTE_MS = 60_000

const CLEANUP_THROTTLE_MS = 60_000

export const HOST_SAMPLES_DDL = `
CREATE TABLE IF NOT EXISTS host_samples (
  ts INTEGER PRIMARY KEY,
  cpu_percent REAL,
  cpu_cores INTEGER,
  memory_used_bytes INTEGER,
  memory_total_bytes INTEGER,
  memory_percent REAL,
  rx_bytes_per_sec REAL,
  tx_bytes_per_sec REAL,
  rss_bytes INTEGER,
  heap_used_bytes INTEGER,
  external_bytes INTEGER
);
`

export const HOST_ROLLUPS_DDL = `
CREATE TABLE IF NOT EXISTS host_metric_rollups (
  bucket_ts INTEGER PRIMARY KEY,
  sample_count INTEGER NOT NULL,
  cpu_percent REAL,
  memory_used_bytes REAL,
  memory_total_bytes REAL,
  memory_percent REAL,
  rx_bytes_per_sec REAL,
  tx_bytes_per_sec REAL,
  rss_bytes REAL
);
`

export const HOST_METRICS_DDL = `${HOST_SAMPLES_DDL}\n${HOST_ROLLUPS_DDL}`

export function ensureHostMetricsTables(db: MemoryDb): void {
  db.exec(HOST_METRICS_DDL)
}

export interface HostCleanupResult {
  rolledSamples: number
  rollupBuckets: number
  deletedRaw: number
  deletedRollups: number
}

export interface HostSampleQuery {
  sinceMs?: number
  untilMs?: number
  limit?: number
}

export interface HostBucketQuery {
  fromMs: number
  toMs: number
  anchorMs: number
  bucketMs: number
  bucketCount: number
}

export interface HostBucketAverage {
  ts: number
  index: number
  sampleCount: number
  cpuPercent: number | null
  memoryUsedBytes: number | null
  memoryTotalBytes: number | null
  memoryPercent: number | null
  rxBytesPerSec: number | null
  txBytesPerSec: number | null
  rssBytes: number | null
}

interface MetricField {
  out: keyof Pick<
    HostBucketAverage,
    | "cpuPercent"
    | "memoryUsedBytes"
    | "memoryTotalBytes"
    | "memoryPercent"
    | "rxBytesPerSec"
    | "txBytesPerSec"
    | "rssBytes"
  >
  column: string
}

const METRIC_FIELDS: readonly MetricField[] = [
  { out: "cpuPercent", column: "cpu_percent" },
  { out: "memoryUsedBytes", column: "memory_used_bytes" },
  { out: "memoryTotalBytes", column: "memory_total_bytes" },
  { out: "memoryPercent", column: "memory_percent" },
  { out: "rxBytesPerSec", column: "rx_bytes_per_sec" },
  { out: "txBytesPerSec", column: "tx_bytes_per_sec" },
  { out: "rssBytes", column: "rss_bytes" },
]

interface BucketAccumulator {
  sampleCount: number
  metrics: Map<string, { sum: number; weight: number }>
}

const CLEANUP_SEEN = new WeakMap<MemoryDb, number>()

const SAMPLE_COLUMNS =
  "ts, cpu_percent, cpu_cores, memory_used_bytes, memory_total_bytes, memory_percent, " +
  "rx_bytes_per_sec, tx_bytes_per_sec, rss_bytes, heap_used_bytes, external_bytes"

function finiteOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null
}

function numberOr(value: unknown, fallback: number): number {
  const parsed = finiteOrNull(value)
  if (parsed !== null) return parsed
  if (typeof value === "string") {
    const fromString = Number(value)
    if (Number.isFinite(fromString)) return fromString
  }
  return fallback
}

export function insertHostSample(db: MemoryDb, sample: StoredHostSample): void {
  ensureHostMetricsTables(db)
  const ts = Date.parse(sample.at)
  if (!Number.isFinite(ts)) return
  db.prepare(
    "INSERT OR REPLACE INTO host_samples(" +
      "ts, cpu_percent, cpu_cores, memory_used_bytes, memory_total_bytes, memory_percent, " +
      "rx_bytes_per_sec, tx_bytes_per_sec, rss_bytes, heap_used_bytes, external_bytes" +
      ") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(
    ts,
    sample.cpu?.percent ?? null,
    sample.cpu?.cores ?? null,
    sample.memory?.usedBytes ?? null,
    sample.memory?.totalBytes ?? null,
    sample.memory?.percent ?? null,
    sample.network?.rxBytesPerSec ?? null,
    sample.network?.txBytesPerSec ?? null,
    sample.process?.rssBytes ?? null,
    sample.process?.heapUsedBytes ?? null,
    sample.process?.externalBytes ?? null,
  )
  maybeCleanupHostMetrics(db, ts)
}

function cpuOf(row: MemoryRowData): StoredHostSample["cpu"] {
  const percent = finiteOrNull(row.cpu_percent)
  const cores = finiteOrNull(row.cpu_cores)
  if (percent === null && cores === null) return null
  return { percent: percent ?? 0, cores: cores ?? 0 }
}

function memoryOf(row: MemoryRowData): StoredHostSample["memory"] {
  const used = finiteOrNull(row.memory_used_bytes)
  const total = finiteOrNull(row.memory_total_bytes)
  const percent = finiteOrNull(row.memory_percent)
  if (used === null && total === null && percent === null) return null
  return { usedBytes: used ?? 0, totalBytes: total ?? 0, percent: percent ?? 0 }
}

function networkOf(row: MemoryRowData): StoredHostSample["network"] {
  const rx = finiteOrNull(row.rx_bytes_per_sec)
  const tx = finiteOrNull(row.tx_bytes_per_sec)
  if (rx === null && tx === null) return null
  return { rxBytesPerSec: rx ?? 0, txBytesPerSec: tx ?? 0 }
}

function processOf(row: MemoryRowData): StoredHostSample["process"] {
  const rss = finiteOrNull(row.rss_bytes)
  const heap = finiteOrNull(row.heap_used_bytes)
  const external = finiteOrNull(row.external_bytes)
  if (rss === null && heap === null && external === null) return null
  return { rssBytes: rss ?? 0, heapUsedBytes: heap ?? 0, externalBytes: external ?? 0 }
}

function sampleFromRow(row: MemoryRowData): StoredHostSample {
  const ts = finiteOrNull(row.ts) ?? 0
  return {
    at: new Date(ts).toISOString(),
    cpu: cpuOf(row),
    memory: memoryOf(row),
    network: networkOf(row),
    process: processOf(row),
  }
}

export function listHostSamples(db: MemoryDb, query: HostSampleQuery = {}): StoredHostSample[] {
  ensureHostMetricsTables(db)
  const clauses: string[] = []
  const params: Array<number> = []
  if (query.sinceMs !== undefined) {
    clauses.push("ts > ?")
    params.push(query.sinceMs)
  }
  if (query.untilMs !== undefined) {
    clauses.push("ts <= ?")
    params.push(query.untilMs)
  }
  const where = clauses.length === 0 ? "" : ` WHERE ${clauses.join(" AND ")}`
  let rows: unknown[]
  if (query.limit !== undefined && query.limit <= 0) return []
  if (query.limit !== undefined) {
    rows = db
      .prepare(`SELECT ${SAMPLE_COLUMNS} FROM (SELECT ${SAMPLE_COLUMNS} FROM host_samples${where} ORDER BY ts DESC LIMIT ?) ORDER BY ts ASC`)
      .all(...params, query.limit) as unknown[]
  } else {
    rows = db.prepare(`SELECT ${SAMPLE_COLUMNS} FROM host_samples${where} ORDER BY ts ASC`).all(...params) as unknown[]
  }
  return rows.map((raw) => sampleFromRow(typeof raw === "object" && raw !== null ? (raw as MemoryRowData) : {}))
}

function accumulator(): BucketAccumulator {
  const metrics = new Map<string, { sum: number; weight: number }>()
  for (const field of METRIC_FIELDS) metrics.set(field.column, { sum: 0, weight: 0 })
  return { sampleCount: 0, metrics }
}

function accumulateRow(target: BucketAccumulator, row: MemoryRowData): void {
  target.sampleCount += numberOr(row.n, 0)
  for (const field of METRIC_FIELDS) {
    const slot = target.metrics.get(field.column)
    if (slot === undefined) continue
    slot.sum += numberOr(row[`s_${field.column}`], 0)
    slot.weight += numberOr(row[`w_${field.column}`], 0)
  }
}

function averageOf(acc: BucketAccumulator, column: string): number | null {
  const slot = acc.metrics.get(column)
  if (slot === undefined || slot.weight <= 0) return null
  return slot.sum / slot.weight
}

function emptyBucket(anchorMs: number, bucketMs: number, index: number): HostBucketAverage {
  return {
    ts: anchorMs + index * bucketMs,
    index,
    sampleCount: 0,
    cpuPercent: null,
    memoryUsedBytes: null,
    memoryTotalBytes: null,
    memoryPercent: null,
    rxBytesPerSec: null,
    txBytesPerSec: null,
    rssBytes: null,
  }
}

function finalizeBucket(acc: BucketAccumulator, anchorMs: number, bucketMs: number, index: number): HostBucketAverage {
  const bucket = emptyBucket(anchorMs, bucketMs, index)
  bucket.sampleCount = acc.sampleCount
  for (const field of METRIC_FIELDS) {
    bucket[field.out] = averageOf(acc, field.column)
  }
  return bucket
}

function rawAggregateSql(): string {
  const sums = METRIC_FIELDS.map(
    (field) => `sum(${field.column}) AS s_${field.column}, count(${field.column}) AS w_${field.column}`,
  ).join(", ")
  return (
    "SELECT CAST((ts - ?) / ? AS INTEGER) AS idx, count(*) AS n, " +
    `${sums} FROM host_samples WHERE ts >= ? AND ts < ? ` +
    "GROUP BY CAST((ts - ?) / ? AS INTEGER) ORDER BY idx ASC"
  )
}

function rollupAggregateSql(): string {
  const sums = METRIC_FIELDS.map(
    (field) =>
      `sum(CASE WHEN ${field.column} IS NOT NULL THEN ${field.column} * sample_count ELSE 0 END) AS s_${field.column}, ` +
      `sum(CASE WHEN ${field.column} IS NOT NULL THEN sample_count ELSE 0 END) AS w_${field.column}`,
  ).join(", ")
  return (
    "SELECT CAST((bucket_ts - ?) / ? AS INTEGER) AS idx, COALESCE(sum(sample_count), 0) AS n, " +
    `${sums} FROM host_metric_rollups WHERE bucket_ts >= ? AND bucket_ts < ? ` +
    "GROUP BY CAST((bucket_ts - ?) / ? AS INTEGER) ORDER BY idx ASC"
  )
}

function accumulateGroups(
  rows: unknown[],
  accs: BucketAccumulator[],
  bucketCount: number,
): void {
  for (const raw of rows) {
    const row = typeof raw === "object" && raw !== null ? (raw as MemoryRowData) : {}
    const index = numberOr(row.idx, -1)
    if (index < 0 || index >= bucketCount) continue
    const target = accs[index]
    if (target !== undefined) accumulateRow(target, row)
  }
}

export function queryHostBuckets(db: MemoryDb, query: HostBucketQuery): HostBucketAverage[] {
  ensureHostMetricsTables(db)
  const count = Math.max(0, Math.trunc(query.bucketCount))
  const accs = Array.from({ length: count }, () => accumulator())
  if (count === 0 || query.bucketMs <= 0) return []
  const rawParams = [
    query.anchorMs,
    query.bucketMs,
    query.fromMs,
    query.toMs,
    query.anchorMs,
    query.bucketMs,
  ]
  const rawRows = db.prepare(rawAggregateSql()).all(...rawParams) as unknown[]
  const rollupParams = [
    query.anchorMs,
    query.bucketMs,
    query.fromMs,
    query.toMs,
    query.anchorMs,
    query.bucketMs,
  ]
  const rollupRows = db.prepare(rollupAggregateSql()).all(...rollupParams) as unknown[]
  accumulateGroups(rawRows, accs, count)
  accumulateGroups(rollupRows, accs, count)
  return accs.map((acc, index) => finalizeBucket(acc, query.anchorMs, query.bucketMs, index))
}

function cleanupSelector(): string {
  const sums = METRIC_FIELDS.map(
    (field) => `sum(${field.column}) AS s_${field.column}, count(${field.column}) AS w_${field.column}`,
  ).join(", ")
  return (
    "SELECT (CAST(ts / ? AS INTEGER) * ?) AS bucket_ts, count(*) AS n, " +
    `${sums} FROM host_samples WHERE ts < ? GROUP BY CAST(ts / ? AS INTEGER) ORDER BY bucket_ts ASC`
  )
}

function readExistingRollup(db: MemoryDb, bucketTs: number): MemoryRowData | undefined {
  return db
    .prepare(
      "SELECT bucket_ts, sample_count, cpu_percent, memory_used_bytes, memory_total_bytes, memory_percent, " +
        "rx_bytes_per_sec, tx_bytes_per_sec, rss_bytes FROM host_metric_rollups WHERE bucket_ts = ?",
    )
    .get(bucketTs) as MemoryRowData | undefined
}

function mergedAverage(existing: number | null, existingCount: number, sum: number, weight: number): number | null {
  if (weight <= 0) return existing
  if (existing === null || existingCount <= 0) return sum / weight
  return (existing * existingCount + sum) / (existingCount + weight)
}

function rollupRowValues(row: MemoryRowData, existing: MemoryRowData | undefined): Array<number | null> {
  const existingCount = existing === undefined ? 0 : numberOr(existing.sample_count, 0)
  return METRIC_FIELDS.map((field) =>
    mergedAverage(
      existing === undefined ? null : finiteOrNull(existing[field.column]),
      existingCount,
      numberOr(row[`s_${field.column}`], 0),
      numberOr(row[`w_${field.column}`], 0),
    ),
  )
}

function writeRollupRow(db: MemoryDb, bucketTs: number, sampleCount: number, averages: Array<number | null>): void {
  db.prepare(
    "INSERT INTO host_metric_rollups(" +
      "bucket_ts, sample_count, cpu_percent, memory_used_bytes, memory_total_bytes, memory_percent, " +
      "rx_bytes_per_sec, tx_bytes_per_sec, rss_bytes" +
      ") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) " +
      "ON CONFLICT(bucket_ts) DO UPDATE SET sample_count = excluded.sample_count, " +
      "cpu_percent = excluded.cpu_percent, memory_used_bytes = excluded.memory_used_bytes, " +
      "memory_total_bytes = excluded.memory_total_bytes, memory_percent = excluded.memory_percent, " +
      "rx_bytes_per_sec = excluded.rx_bytes_per_sec, tx_bytes_per_sec = excluded.tx_bytes_per_sec, " +
      "rss_bytes = excluded.rss_bytes",
  ).run(bucketTs, sampleCount, ...averages)
}

function rollupRawRows(db: MemoryDb, rawCutoff: number): { rolledSamples: number; rollupBuckets: number } {
  const rows = db.prepare(cleanupSelector()).all(MINUTE_MS, MINUTE_MS, rawCutoff, MINUTE_MS) as unknown[]
  let rolledSamples = 0
  let rollupBuckets = 0
  for (const raw of rows) {
    const row = typeof raw === "object" && raw !== null ? (raw as MemoryRowData) : {}
    const bucketTs = finiteOrNull(row.bucket_ts)
    if (bucketTs === null) continue
    const rawCount = numberOr(row.n, 0)
    const existing = readExistingRollup(db, bucketTs)
    const existingCount = existing === undefined ? 0 : numberOr(existing.sample_count, 0)
    const averages = rollupRowValues(row, existing)
    writeRollupRow(db, bucketTs, existingCount + rawCount, averages)
    rolledSamples += rawCount
    rollupBuckets += 1
  }
  return { rolledSamples, rollupBuckets }
}

export function cleanupHostMetrics(db: MemoryDb, nowMs: number = Date.now()): HostCleanupResult {
  ensureHostMetricsTables(db)
  const rawCutoff = Math.floor((nowMs - HOST_RAW_RETENTION_MS) / MINUTE_MS) * MINUTE_MS
  const rollupCutoff = nowMs - HOST_ROLLUP_RETENTION_MS
  db.exec("BEGIN")
  try {
    const rolled = rollupRawRows(db, rawCutoff)
    const rawResult = db.prepare("DELETE FROM host_samples WHERE ts < ?").run(rawCutoff)
    const rollupResult = db.prepare("DELETE FROM host_metric_rollups WHERE bucket_ts < ?").run(rollupCutoff)
    db.exec("COMMIT")
    return {
      rolledSamples: rolled.rolledSamples,
      rollupBuckets: rolled.rollupBuckets,
      deletedRaw: numberOr(rawResult.changes, 0),
      deletedRollups: numberOr(rollupResult.changes, 0),
    }
  } catch (error) {
    db.exec("ROLLBACK")
    throw error
  }
}

export function maybeCleanupHostMetrics(db: MemoryDb, nowMs: number = Date.now()): HostCleanupResult {
  const last = CLEANUP_SEEN.get(db)
  if (last !== undefined && nowMs >= last && nowMs - last < CLEANUP_THROTTLE_MS) {
    return { rolledSamples: 0, rollupBuckets: 0, deletedRaw: 0, deletedRollups: 0 }
  }
  CLEANUP_SEEN.set(db, nowMs)
  return cleanupHostMetrics(db, nowMs)
}
