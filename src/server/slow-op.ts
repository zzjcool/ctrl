export const SLOW_MS = 50

export const FLUSH_MS = 5_000

export const FLUSH_COUNT = 20

export const RATE_LIMIT_MS = 10_000

export const SLOW_OP_ENV = "CTRL_SLOW_OP"

interface SlowRecord {
  op: string
  ms: number
}

const buffer: SlowRecord[] = []

const lastHighWater = new Map<string, number>()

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

export function timed<T>(op: string, fn: () => T): T {
  if (!enabled) return fn()
  const started = hrNow()
  const result = fn()
  recordSlow(op, hrNow() - started)
  return result
}

export function recordSlow(op: string, ms: number): void {
  if (!enabled) return
  if (!Number.isFinite(ms) || ms < SLOW_MS) return
  const now = Date.now()
  const last = lastHighWater.get(op)
  if (last !== undefined && now - last < RATE_LIMIT_MS) return
  lastHighWater.set(op, now)
  armExitHooks()
  buffer.push({ op, ms })
  if (buffer.length >= FLUSH_COUNT) {
    flushSlowOps()
    return
  }
  armFlush()
}

export function flushSlowOps(): string[] {
  if (flushTimer !== undefined) {
    clearTimeout(flushTimer)
    flushTimer = undefined
  }
  if (buffer.length === 0) return []
  const lines = buffer.splice(0, buffer.length).map((entry) => `slow: ${entry.op} ${entry.ms.toFixed(1)}ms`)
  for (const line of lines) sink(line)
  return lines
}

export function __resetSlowOpForTests(): void {
  buffer.splice(0, buffer.length)
  lastHighWater.clear()
  enabled = process.env[SLOW_OP_ENV] === "1"
  sink = (line) => {
    process.stdout.write(`${line}\n`)
  }
  if (flushTimer !== undefined) {
    clearTimeout(flushTimer)
    flushTimer = undefined
  }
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
