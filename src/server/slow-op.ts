export const SLOW_MS = 50

export const FLUSH_MS = 5_000

export const FLUSH_COUNT = 20

export const RATE_LIMIT_MS = 10_000

export const SLOW_OP_ENV = "CTRL_SLOW_OP"

export const META_KEY_MAX = 5

export const META_VALUE_MAX = 200

export interface SlowMeta {
  [key: string]: string | number | boolean
}

export interface SlowSpan {
  end: (meta?: SlowMeta) => number
}

export interface SlowOpBucket {
  op: string
  count: number
  totalMs: number
  avgMs: number
  maxMs: number
  lastMs: number
  lastAt: string
}

export interface SlowOpSnapshot {
  enabled: boolean
  thresholdMs: number
  total: number
  ops: SlowOpBucket[]
}

export const SLOW_OP_TOP_N = 10

export const SLOW_OP_MAX_OPS = 64

interface SlowAggregate {
  op: string
  count: number
  totalMs: number
  maxMs: number
  lastMs: number
  lastAt: string
}

const aggregates = new Map<string, SlowAggregate>()

export function slowOpSnapshot(limit: number = SLOW_OP_TOP_N): SlowOpSnapshot {
  const top = Math.max(1, Math.min(Math.trunc(limit), SLOW_OP_MAX_OPS))
  let total = 0
  const ops: SlowOpBucket[] = []
  for (const entry of aggregates.values()) {
    total += entry.count
    ops.push({
      op: entry.op,
      count: entry.count,
      totalMs: round(entry.totalMs),
      avgMs: round(entry.totalMs / entry.count),
      maxMs: round(entry.maxMs),
      lastMs: round(entry.lastMs),
      lastAt: entry.lastAt,
    })
  }
  ops.sort((a, b) => b.maxMs - a.maxMs || b.count - a.count || a.op.localeCompare(b.op))
  return { enabled, thresholdMs: threshold, total, ops: ops.slice(0, top) }
}

function aggregateSlow(op: string, ms: number): void {
  const existing = aggregates.get(op)
  const lastAt = new Date().toISOString()
  if (existing !== undefined) {
    existing.count += 1
    existing.totalMs += ms
    existing.maxMs = Math.max(existing.maxMs, ms)
    existing.lastMs = ms
    existing.lastAt = lastAt
    return
  }
  if (aggregates.size >= SLOW_OP_MAX_OPS) {
    let oldest: SlowAggregate | undefined
    for (const entry of aggregates.values()) {
      if (oldest === undefined || entry.lastAt < oldest.lastAt) oldest = entry
    }
    if (oldest !== undefined) aggregates.delete(oldest.op)
  }
  aggregates.set(op, { op, count: 1, totalMs: ms, maxMs: ms, lastMs: ms, lastAt })
}

function round(ms: number): number {
  return Math.round(ms * 10) / 10
}

interface SlowRecord {
  op: string
  ms: number
  meta: SlowMeta | undefined
}

const buffer: SlowRecord[] = []

const lastHighWater = new Map<string, number>()

let threshold = SLOW_MS

let enabled = process.env[SLOW_OP_ENV] === "1"

let sink: (line: string) => void = (line) => {
  process.stdout.write(`${line}\n`)
}

let flushTimer: ReturnType<typeof setTimeout> | undefined

let hooksArmed = false

export function slowOpEnabled(): boolean {
  return enabled
}

export function setSlowOpEnabled(value: boolean): void {
  enabled = value
}

export function setSlowOpSink(next: (line: string) => void): void {
  sink = next
}

export function __setSlowThresholdForTests(ms: number): void {
  threshold = ms
}

export function timed<T>(op: string, fn: () => T, meta?: () => SlowMeta): T {
  if (!enabled) return fn()
  const started = hrNow()
  const result = fn()
  record(op, hrNow() - started, meta)
  return result
}

export function beginSlow(op: string): SlowSpan {
  const started = hrNow()
  let recorded = false
  return {
    end(meta?: SlowMeta): number {
      const ms = hrNow() - started
      if (recorded) return ms
      recorded = true
      recordSlow(op, ms, meta)
      return ms
    },
  }
}

export function recordSlow(op: string, ms: number, meta?: SlowMeta): void {
  record(op, ms, meta === undefined ? undefined : () => meta)
}

export function flushSlowOps(): string[] {
  if (flushTimer !== undefined) {
    clearTimeout(flushTimer)
    flushTimer = undefined
  }
  if (buffer.length === 0) return []
  const lines = buffer.splice(0, buffer.length).map(formatRecord)
  for (const line of lines) sink(line)
  return lines
}

export function __resetSlowOpForTests(): void {
  buffer.splice(0, buffer.length)
  lastHighWater.clear()
  aggregates.clear()
  threshold = SLOW_MS
  enabled = process.env[SLOW_OP_ENV] === "1"
  sink = (line) => {
    process.stdout.write(`${line}\n`)
  }
  if (flushTimer !== undefined) {
    clearTimeout(flushTimer)
    flushTimer = undefined
  }
}

function record(op: string, ms: number, meta?: () => SlowMeta): void {
  if (!enabled) return
  if (!Number.isFinite(ms) || ms < threshold) return
  aggregateSlow(op, ms)
  const now = Date.now()
  const last = lastHighWater.get(op)
  if (last !== undefined && now - last < RATE_LIMIT_MS) return
  lastHighWater.set(op, now)
  armExitHooks()
  buffer.push({ op, ms, meta: meta === undefined ? undefined : clipMeta(meta()) })
  if (buffer.length >= FLUSH_COUNT) {
    flushSlowOps()
    return
  }
  armFlush()
}

function clipMeta(meta: SlowMeta): SlowMeta | undefined {
  const pairs = Object.entries(meta).slice(0, META_KEY_MAX)
  if (pairs.length === 0) return undefined
  const clipped: SlowMeta = {}
  for (const [key, value] of pairs) {
    clipped[key] = typeof value === "string" && value.length > META_VALUE_MAX
      ? `${value.slice(0, META_VALUE_MAX)}…`
      : value
  }
  return clipped
}

function formatRecord(entry: SlowRecord): string {
  const head = `slow: ${entry.op} ${entry.ms.toFixed(1)}ms`
  const meta = entry.meta
  if (meta === undefined) return head
  const parts: string[] = []
  for (const [key, value] of Object.entries(meta)) parts.push(`${key}=${formatValue(value)}`)
  return parts.length === 0 ? head : `${head} ${parts.join(" ")}`
}

function formatValue(value: string | number | boolean): string {
  if (typeof value !== "number") return String(value)
  return Number.isInteger(value) ? String(value) : value.toFixed(1)
}

function armFlush(): void {
  if (flushTimer !== undefined) return
  flushTimer = setTimeout(() => {
    flushTimer = undefined
    flushSlowOps()
  }, FLUSH_MS)
  flushTimer.unref?.()
}

function armExitHooks(): void {
  if (hooksArmed) return
  hooksArmed = true
  process.on("exit", () => {
    flushSlowOps()
  })
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.once(signal, () => {
      flushSlowOps()
      if (process.listenerCount(signal) === 0) process.kill(process.pid, signal)
    })
  }
}

function hrNow(): number {
  return Number(process.hrtime.bigint()) / 1e6
}
