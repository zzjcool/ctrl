export const LAG_WARN_MS = 200

const DEFAULT_INTERVAL_MS = 50

const DEFAULT_SUMMARY_MS = 600_000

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

export interface LoopLagOptions {
  intervalMs?: number
  warnMs?: number
  summaryMs?: number
  tasks?: () => string
  write?: (line: string) => void
  now?: () => number
}

export interface TaskSources {
  turns: { isRunning: (sessionId: string) => boolean }
  dreams: { running: boolean }
}

const declaredTasks = new Set<string>()

const activeTasks = new Map<string, number>()

export function registerTaskNames(names: string[]): void {
  for (const name of names) {
    const trimmed = name.trim()
    if (trimmed !== "") declaredTasks.add(trimmed)
  }
}

export function withTaskLabel<T>(name: string, fn: () => T): T {
  const count = (activeTasks.get(name) ?? 0) + 1
  activeTasks.set(name, count)
  const release = (): void => {
    const left = (activeTasks.get(name) ?? 1) - 1
    if (left > 0) activeTasks.set(name, left)
    else activeTasks.delete(name)
  }
  let result: T
  try {
    result = fn()
  } catch (error) {
    release()
    throw error
  }
  if (result instanceof Promise) return result.finally(release) as T
  release()
  return result
}

export function describeRunningTasks(ctx: TaskSources, sessionId: string): string {
  const names: string[] = []
  if (ctx.turns.isRunning(sessionId)) names.push("turn")
  if (ctx.dreams.running) names.push("dream")
  return names.length === 0 ? "none" : names.join(",")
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
  const now = options.now ?? hrNow
  const write =
    options.write ??
    ((line: string): void => {
      process.stdout.write(`${line}\n`)
    })
  let window: number[] = []
  let last = now()
  let windowStart = last
  const timer = setInterval(() => {
    const tick = now()
    const gapMs = tick - last
    last = tick
    const lagMs = Math.max(0, gapMs - intervalMs)
    window.push(lagMs)
    if (lagMs > warnMs) {
      write(
        `loop-lag: BLOCKED ${round(gapMs)}ms (lag ${round(lagMs)}ms) at ${new Date().toISOString()} tasks=${labelTasks(options)}`,
      )
    }
    const elapsedMs = tick - windowStart
    if (elapsedMs >= summaryMs) {
      const summary = summarizeLag(window)
      write(
        `loop-lag: SUMMARY n=${summary.n} p50=${round(summary.p50)}ms p95=${round(summary.p95)}ms max=${round(summary.max)}ms over200=${summary.over200} window=${Math.round(elapsedMs / 1000)}s`,
      )
      window = []
      windowStart = tick
    }
  }, intervalMs)
  timer.unref()
  return {
    stop: () => {
      clearInterval(timer)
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
  for (const name of activeTasks.keys()) if (!labels.includes(name)) labels.push(name)
  if (labels.length > 0) return labels.join(",")
  if (authoritative) return "none"
  return declaredTasks.size > 0 ? "none" : "unknown"
}
