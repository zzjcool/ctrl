import { activeTaskNames, registerTask } from "./task-registry.ts"

export const LAG_WARN_MS = 200

const DEFAULT_INTERVAL_MS = 50

const DEFAULT_SUMMARY_MS = 600_000

export const BLOCKED_REPORT_MS = 300_000

export interface LagSummary {
  n: number
  p50: number
  p95: number
  max: number
  over200: number
}

export interface LoopLagHandle {
  stop: () => void
}

export interface LoopLagSnapshot {
  enabled: boolean
  samples: number
  p50Ms: number
  p95Ms: number
  p99Ms: number
  maxMs: number
  over200: number
  blockedCount: number
  lastBlockedAt: string | null
}

export const RECENT_LAG_MAX = 500

const recentLag: number[] = []

let activeMonitors = 0

let blockedCount = 0

let lastBlockedAt: string | null = null

export function loopLagSnapshot(): LoopLagSnapshot {
  const summary = summarizeLag(recentLag)
  return {
    enabled: activeMonitors > 0,
    samples: summary.n,
    p50Ms: summary.p50,
    p95Ms: summary.p95,
    p99Ms: percentile(recentLag, 99),
    maxMs: summary.max,
    over200: summary.over200,
    blockedCount,
    lastBlockedAt,
  }
}

export function __resetLoopLagForTests(): void {
  recentLag.splice(0, recentLag.length)
  activeMonitors = 0
  blockedCount = 0
  lastBlockedAt = null
}

function percentile(samples: number[], rank: number): number {
  if (samples.length === 0) return 0
  const sorted = [...samples].sort((a, b) => a - b)
  const position = Math.ceil((rank / 100) * sorted.length) - 1
  return sorted[Math.min(sorted.length - 1, Math.max(0, position))] as number
}

function rememberLag(lagMs: number): void {
  recentLag.push(lagMs)
  if (recentLag.length > RECENT_LAG_MAX) recentLag.splice(0, recentLag.length - RECENT_LAG_MAX)
}

export interface CpuSample {
  user: number
  system: number
}

export interface LoopLagOptions {
  intervalMs?: number
  warnMs?: number
  summaryMs?: number
  blockedReportMs?: number
  tasks?: () => string
  write?: (line: string) => void
  now?: () => number
  cpuUsage?: () => CpuSample
}

export interface TaskSources {
  turns: { isRunning: (sessionId: string) => boolean }
  dreams: { running: boolean }
}

export function withTaskLabel<T>(name: string, fn: () => T): T {
  const handle = registerTask(name)
  let result: T
  try {
    result = fn()
  } catch (error) {
    handle.unregister()
    throw error
  }
  if (result instanceof Promise) return result.finally(() => handle.unregister()) as T
  handle.unregister()
  return result
}

export function describeRunningTasks(ctx: TaskSources, sessionId: string): string {
  const names = new Set(activeTaskNames())
  if (ctx.turns.isRunning(sessionId)) names.add("turn")
  if (ctx.dreams.running) names.add("dream")
  return names.size === 0 ? "none" : [...names].sort().join(",")
}

export function summarizeLag(samples: number[]): LagSummary {
  if (samples.length === 0) return { n: 0, p50: 0, p95: 0, max: 0, over200: 0 }
  const sorted = [...samples].sort((a, b) => a - b)
  const rank = (percentile: number): number => {
    const position = Math.ceil((percentile / 100) * sorted.length) - 1
    return sorted[Math.min(sorted.length - 1, Math.max(0, position))]
  }
  let over200 = 0
  for (const sample of samples) if (sample > LAG_WARN_MS) over200 += 1
  return {
    n: samples.length,
    p50: rank(50),
    p95: rank(95),
    max: sorted[sorted.length - 1],
    over200,
  }
}

export function startLoopLagMonitor(options: LoopLagOptions = {}): LoopLagHandle {
  const intervalMs = options.intervalMs ?? DEFAULT_INTERVAL_MS
  const warnMs = options.warnMs ?? LAG_WARN_MS
  const summaryMs = options.summaryMs ?? DEFAULT_SUMMARY_MS
  const blockedReportMs = options.blockedReportMs ?? BLOCKED_REPORT_MS
  const now = options.now ?? hrNow
  const write =
    options.write ??
    ((line: string): void => {
      process.stdout.write(`${line}\n`)
    })
  const cpuUsage = options.cpuUsage ?? process.cpuUsage
  let window: number[] = []
  let last = now()
  let lastCpu = cpuUsage()
  let windowStart = last
  let worstReported = 0
  let folded = 0
  let lastBlockedLineAt = Number.NEGATIVE_INFINITY
  const timer = setInterval(() => {
    const tick = now()
    const gapMs = tick - last
    last = tick
    const sampled = cpuUsage()
    const cpuMs = (sampled.user + sampled.system - lastCpu.user - lastCpu.system) / 1000
    lastCpu = sampled
    const lagMs = Math.max(0, gapMs - intervalMs)
    window.push(lagMs)
    rememberLag(lagMs)
    if (lagMs > warnMs) {
      blockedCount += 1
      lastBlockedAt = new Date().toISOString()
      folded += 1
      const newWorst = lagMs > worstReported
      if (newWorst || tick - lastBlockedLineAt >= blockedReportMs) {
        if (newWorst) worstReported = lagMs
        const held = folded === 1 ? "" : ` folded=${folded}`
        lastBlockedLineAt = tick
        folded = 0
        write(
          `loop-lag: BLOCKED ${round(gapMs)}ms (lag ${round(lagMs)}ms) at ${new Date().toISOString()} tasks=${labelTasks(options)} cpu=${round(Math.max(0, cpuMs))}ms${held}`,
        )
      }
    }
    const elapsedMs = tick - windowStart
    if (elapsedMs >= summaryMs) {
      const summary = summarizeLag(window)
      write(
        `loop-lag: SUMMARY n=${summary.n} p50=${round(summary.p50)}ms p95=${round(summary.p95)}ms max=${round(summary.max)}ms over200=${summary.over200} window=${Math.round(elapsedMs / 1000)}s`,
      )
      window = []
      windowStart = tick
      worstReported = 0
    }
  }, intervalMs)
  timer.unref()
  activeMonitors += 1
  return {
    stop: () => {
      clearInterval(timer)
      activeMonitors = Math.max(0, activeMonitors - 1)
    },
  }
}

function hrNow(): number {
  return Number(process.hrtime.bigint()) / 1e6
}

function round(ms: number): number {
  return Math.round(ms * 10) / 10
}

function labelTasks(options: LoopLagOptions): string {
  const labels: string[] = []
  let authoritative = false
  if (options.tasks !== undefined) {
    let provided: string
    try {
      provided = options.tasks()
    } catch {
      return "unknown"
    }
    authoritative = true
    for (const name of provided.split(",")) {
      const trimmed = name.trim()
      if (trimmed !== "" && trimmed !== "none" && !labels.includes(trimmed)) labels.push(trimmed)
    }
  }
  for (const name of activeTaskNames()) if (!labels.includes(name)) labels.push(name)
  if (labels.length > 0) return labels.join(",")
  return authoritative ? "none" : "unknown"
}
