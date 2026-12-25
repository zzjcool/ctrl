import { closeSync, openSync, readFileSync, unlinkSync, writeSync } from "node:fs"
import { join } from "node:path"
import type { TriggerService } from "./service-types.ts"

export interface TriggerSchedulerTimers {
  after(ms: number, fn: () => void): () => void
}

export interface TriggerSchedulerLock {
  release(): void
}

export interface TriggerSchedulerLeader {
  tryAcquire(): TriggerSchedulerLock | undefined
}

export interface TriggerSchedulerDeps {
  service: Pick<TriggerService, "processDue" | "nextDueAt" | "recoverInterrupted">
  now?: () => number
  timers?: TriggerSchedulerTimers
  getTickMs: () => number
  isPaused?: () => boolean
  leader?: TriggerSchedulerLeader
  log?: (line: string) => void
}

export interface TriggerSchedulerStats {
  ticks: number
  processed: number
  created: number
  skipped: number
  failed: number
  missed: number
  lastTickAt: number | null
  lastDispatchAt: number | null
  lastSkipReason: string | null
  lastError: string | null
}

export interface TriggerScheduler {
  start(): void
  stop(): void
  notify(): void
  tick(): Promise<boolean>
  stats(): TriggerSchedulerStats
  lastDispatchAt(): number | null
}

interface SchedulerCore {
  deps: TriggerSchedulerDeps
  now: () => number
  timers: TriggerSchedulerTimers
  log: (line: string) => void
  stats: TriggerSchedulerStats
  started: boolean
  stopped: boolean
  running: boolean
  timer: (() => void) | undefined
  lock: TriggerSchedulerLock | undefined
}

const DEFAULT_TICK_MS = 15_000

const MIN_TIMER_MS = 50

const systemTimers: TriggerSchedulerTimers = {
  after(ms, fn) {
    const timer = setTimeout(fn, ms)
    timer.unref?.()
    return () => clearTimeout(timer)
  },
}

function emptyStats(): TriggerSchedulerStats {
  return {
    ticks: 0,
    processed: 0,
    created: 0,
    skipped: 0,
    failed: 0,
    missed: 0,
    lastTickAt: null,
    lastDispatchAt: null,
    lastSkipReason: null,
    lastError: null,
  }
}

function clearTimer(core: SchedulerCore): void {
  if (core.timer === undefined) return
  const cancel = core.timer
  core.timer = undefined
  cancel()
}

function tickMs(core: SchedulerCore): number {
  let value = DEFAULT_TICK_MS
  try {
    value = core.deps.getTickMs()
  } catch {
    value = DEFAULT_TICK_MS
  }
  if (!Number.isFinite(value) || value < 1_000) return DEFAULT_TICK_MS
  return Math.trunc(value)
}

function paused(core: SchedulerCore): boolean {
  try {
    return core.deps.isPaused?.() === true
  } catch {
    return false
  }
}

function arm(core: SchedulerCore, overrideDelay?: number): void {
  clearTimer(core)
  if (core.stopped || !core.started) return
  if (core.deps.leader !== undefined && core.lock === undefined) return
  const current = core.now()
  const interval = tickMs(core)
  let delay = interval
  if (!paused(core)) {
    const due = core.deps.service.nextDueAt()
    if (due !== null) delay = Math.min(interval, Math.max(0, due - current))
  }
  if (overrideDelay !== undefined) delay = Math.min(delay, overrideDelay)
  delay = Math.max(MIN_TIMER_MS, Math.trunc(delay))
  core.timer = core.timers.after(delay, () => {
    core.timer = undefined
    void runTick(core)
  })
}

async function runTick(core: SchedulerCore): Promise<boolean> {
  if (core.stopped || core.running) return false
  core.running = true
  const at = core.now()
  core.stats.ticks += 1
  core.stats.lastTickAt = at
  try {
    if (paused(core)) {
      core.stats.lastSkipReason = "paused"
      return false
    }
    if (core.deps.leader !== undefined && core.lock === undefined) {
      core.lock = core.deps.leader.tryAcquire()
      if (core.lock === undefined) {
        core.stats.lastSkipReason = "not-leader"
        return false
      }
    }
    const result = await core.deps.service.processDue(at)
    core.stats.processed += result.processed
    core.stats.created += result.created
    core.stats.skipped += result.skipped
    core.stats.failed += result.failed
    core.stats.missed += result.missed
    if (result.processed > 0) core.stats.lastDispatchAt = core.now()
    core.stats.lastError = null
    core.stats.lastSkipReason = result.processed === 0 ? "no-due" : null
    return result.processed > 0
  } catch (error) {
    core.stats.lastError = error instanceof Error ? error.message : String(error)
    core.log(`trigger scheduler tick failed: ${core.stats.lastError}`)
    return false
  } finally {
    core.running = false
    if (!core.stopped) arm(core)
  }
}

function startScheduler(core: SchedulerCore): void {
  if (core.started || core.stopped) return
  core.started = true
  if (core.deps.leader !== undefined) {
    core.lock = core.deps.leader.tryAcquire()
    if (core.lock === undefined) {
      core.log("trigger scheduler is not the leader; automatic triggers stay idle")
      return
    }
  }
  void core.deps.service
    .recoverInterrupted(core.now())
    .catch((error: unknown) => core.log(`trigger scheduler recovery failed: ${error instanceof Error ? error.message : String(error)}`))
    .finally(() => {
      if (!core.stopped) void runTick(core)
    })
}

function stopScheduler(core: SchedulerCore): void {
  if (core.stopped) return
  core.stopped = true
  core.started = false
  clearTimer(core)
  if (core.lock !== undefined) {
    try {
      core.lock.release()
    } catch {}
    core.lock = undefined
  }
}

function notifyScheduler(core: SchedulerCore): void {
  if (core.stopped || !core.started) return
  if (core.running) return
  arm(core, 0)
}

export function createTriggerScheduler(deps: TriggerSchedulerDeps): TriggerScheduler {
  const core: SchedulerCore = {
    deps,
    now: deps.now ?? Date.now,
    timers: deps.timers ?? systemTimers,
    log: deps.log ?? ((line: string) => process.stderr.write(`ctrl: ${line}\n`)),
    stats: emptyStats(),
    started: false,
    stopped: false,
    running: false,
    timer: undefined,
    lock: undefined,
  }
  return {
    start: () => startScheduler(core),
    stop: () => stopScheduler(core),
    notify: () => notifyScheduler(core),
    tick: () => runTick(core),
    stats: () => ({ ...core.stats }),
    lastDispatchAt: () => core.stats.lastDispatchAt,
  }
}

export function createTriggerLeader(agentHome: string): TriggerSchedulerLeader {
  const lockPath = join(agentHome, "triggers-scheduler.lock")
  const tryOpen = (): TriggerSchedulerLock | undefined => {
    try {
      const fd = openSync(lockPath, "wx")
      try {
        writeSync(fd, `${process.pid}\n`)
      } finally {
        closeSync(fd)
      }
      let released = false
      return {
        release() {
          if (released) return
          released = true
          try {
            const raw = readFileSync(lockPath, "utf8").trim()
            if (raw === String(process.pid)) unlinkSync(lockPath)
          } catch {}
        },
      }
    } catch {
      return undefined
    }
  }
  return {
    tryAcquire() {
      const first = tryOpen()
      if (first !== undefined) return first
      let pid = 0
      try {
        pid = Number.parseInt(readFileSync(lockPath, "utf8").trim(), 10)
      } catch {
        return undefined
      }
      if (Number.isFinite(pid) && pid > 0 && processAlive(pid)) return undefined
      try {
        unlinkSync(lockPath)
      } catch {}
      return tryOpen()
    },
  }
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM"
  }
}
