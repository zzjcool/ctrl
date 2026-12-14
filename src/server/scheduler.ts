import type { BlockedRef, FocusItem, ResolvedRef } from "../memory/focus.ts"
import { DEFAULT_SCHEDULER_DEBOUNCE_MS, DEFAULT_SCHEDULER_TICK_MS } from "../settings/defaults.ts"
import { schedulerDay } from "../kernel/schedule/keys.ts"
import { systemSchedulerTimers, type SchedulerCancel, type SchedulerTimers } from "./scheduler-timers.ts"
import { SCHEDULER_BUDGET_SPENT_REASON, schedulerBudgetState } from "../kernel/schedule/budget.ts"
import { debounceMsFor } from "../kernel/schedule/debounce.ts"
import {
  agentOwnedState,
  candidateItems,
  earliestSignalDue,
  pumpableState,
  readyQueue,
} from "../kernel/schedule/readiness.ts"
import {
  SCHEDULER_TICK_SOURCES,
  type SchedulerBudgetState,
  type SchedulerPumpReason,
  type SchedulerTickSource,
} from "../kernel/focus/types.ts"
import { errorMessage } from "../shared/strings.ts"

export {
  DEFAULT_SCHEDULER_COOLDOWN_MS,
  DEFAULT_SCHEDULER_DEBOUNCE_MS,
  DEFAULT_SCHEDULER_MAX_ATTEMPTS_PER_DAY,
  DEFAULT_SCHEDULER_TICK_MS,
  DEFAULT_SCHEDULER_TOKEN_BUDGET,
} from "../settings/defaults.ts"

export type { SchedulerBudgetState } from "../kernel/focus/types.ts"
export type { SchedulerCancel, SchedulerTimers } from "./scheduler-timers.ts"
export type { BlockedRef, FocusEvidence, FocusItem, ResolvedRef } from "../memory/focus.ts"
export { debounceMsFor } from "../kernel/schedule/debounce.ts"
export { SCHEDULER_BUDGET_SPENT_REASON, schedulerBudgetState } from "../kernel/schedule/budget.ts"
export { SCHEDULER_TICK_SOURCES } from "../kernel/focus/types.ts"
export {
  SCHEDULER_ATTEMPT_PREFIX,
  SCHEDULER_DISPATCH_PREFIX,
  SCHEDULER_FAILURE_PREFIX,
  schedulerAttemptKey,
  schedulerDay,
  schedulerDispatchKey,
  schedulerFailureKey,
} from "../kernel/schedule/keys.ts"
export {
  agentOwnedState,
  dispatchableToday,
  earliestSignalDue,
  goalsHeldByChildren,
  parentOf,
  pickNext,
  pumpableState,
  schedulableState,
  schedulerReadiness,
  schedulerReasons,
  unlockedBy,
} from "../kernel/schedule/readiness.ts"

export const SCHEDULER_PAUSE_LINE = `scheduler paused — the ${SCHEDULER_BUDGET_SPENT_REASON}`

export const SCHEDULER_RESUME_LINE = "scheduler resumed — the daily token budget is available"

export const SCHEDULER_READY_REASONS = ["no-ready", "agent-in-progress", "no-slot", "no-worker"] as const

export type SchedulerSource = "turn" | "job" | "proposal" | "focus"

export interface SchedulerTickCounts {
  turn: number
  job: number
  focus: number
  proposal: number
  ticker: number
}

export interface SchedulerDeps {
  now?: () => number
  timers?: SchedulerTimers
  listFocus: () => FocusItem[]
  resolveRef: (ref: BlockedRef) => ResolvedRef
  budget: () => SchedulerBudgetState
  log: (line: string) => void
  paused?: () => boolean
  slots?: () => SchedulerSlots
  readAttempts?: (focusId: string, day: string) => number
}

export interface SchedulerOptions {
  debounceMs?: number | (() => number)
  cooldownMs?: number | (() => number)
  maxAttemptsPerDay?: number | (() => number)
  tickMs?: number
}

export interface SchedulerStats {
  notified: number
  dispatched: number
  lastDispatchAt: number | null
}

export type SchedulerSkipReason = "overBudget" | "cooldown" | "other"

export interface SchedulerSkipCounts {
  turnRunning: number
  jobRunning: number
  overBudget: number
  cooldown: number
  other: number
}

export interface FocusDispatchability {
  attempts: number
  dispatchedToday: number
  backedOff: boolean
  inFlight: boolean
  whyNotDispatchable: string | null
}

export interface SchedulerSlots {
  running: number
  max: number
}

export interface SchedulerPumpState {
  enabled: boolean
  ready: number
  pumpable: number
  pumped: number
  claimed: string[]
  lastPumpAt: number | null
  lastReason: SchedulerPumpReason | null
  lastReasonAt: number | null
  wakeFallbacks: Partial<Record<SchedulerPumpReason, number>>
  workersStarted: number
  backoffFailures: number
  wakesToday: number
  wakeCap: number
}

export interface SchedulerActivity {
  skipped: SchedulerSkipCounts
  ticksBySource: SchedulerTickCounts
  countersSince: number
  suppressed: number
  lastSkipReason: SchedulerSkipReason | null
  lastSkipAt: number | null
  lastTickAt: number | null
  pump: SchedulerPumpState
}

export interface SchedulerReadinessView {
  ready: number
  oldestReadyWaitMs: number | null
}

export interface Scheduler {
  notify(source: SchedulerSource): void
  tick(): boolean
  stop(): void
  stats(): SchedulerStats
  budget(): SchedulerBudgetState
  activity(): SchedulerActivity
  dispatchability(): Map<string, FocusDispatchability>
  readiness(): SchedulerReadinessView
}

export function schedulerReadinessView(
  items: readonly FocusItem[],
  resolve: (ref: BlockedRef) => ResolvedRef,
  now: number,
): SchedulerReadinessView {
  try {
    const ready = readyQueue([...items], resolve, { open: pumpableState })
    return { ready: ready.length, oldestReadyWaitMs: oldestReadyWait(ready, now) }
  } catch {
    return { ready: 0, oldestReadyWaitMs: null }
  }
}

function oldestReadyWait(ready: readonly FocusItem[], now: number): number | null {
  let oldest: number | null = null
  for (const item of ready) {
    const at = Date.parse(item.updatedAt)
    if (!Number.isFinite(at)) continue
    const waited = Math.max(0, now - at)
    if (oldest === null || waited > oldest) oldest = waited
  }
  return oldest
}

export function createScheduler(deps: SchedulerDeps, opts: SchedulerOptions = {}): Scheduler {
  const currentMs = deps.now ?? Date.now
  const timers = deps.timers ?? systemSchedulerTimers
  const debounceMs = Math.max(0, Math.trunc(optionValue(opts.debounceMs, DEFAULT_SCHEDULER_DEBOUNCE_MS)))
  const tickMs = Math.max(0, Math.trunc(number(opts.tickMs, DEFAULT_SCHEDULER_TICK_MS)))
  let timer: SchedulerCancel | undefined
  let wakeTimer: SchedulerCancel | undefined
  let pending = false
  let stopped = false
  let notified = 0
  let pendingSource: SchedulerSource | undefined
  let pumpReady = 0
  let pumpable = 0
  let pumpReason: SchedulerPumpReason | null = null
  let pumpReasonAt: number | null = null
  let budgetSuppressed = 0
  let budgetState = "open"
  const countersSince = currentMs()
  const skipped: SchedulerSkipCounts = { turnRunning: 0, jobRunning: 0, overBudget: 0, cooldown: 0, other: 0 }
  const ticksBySource: SchedulerTickCounts = { turn: 0, job: 0, focus: 0, proposal: 0, ticker: 0 }
  let lastSkipReason: SchedulerSkipReason | null = null
  let lastSkipAt: number | null = null
  let lastTickAt: number | null = null

  function fire(): void {
    timer = undefined
    if (stopped || !pending) return
    tick()
  }

  function cancelWake(): void {
    if (wakeTimer === undefined) return
    wakeTimer()
    wakeTimer = undefined
  }

  function armSignalWake(): void {
    if (stopped) return
    cancelWake()
    let due: number | null = null
    try {
      due = earliestSignalDue(deps.listFocus(), currentMs())
    } catch (error) {
      deps.log(`scheduler could not read the pending signal deadlines: ${errorMessage(error)}`)
      return
    }
    if (due === null) return
    const cap = tickMs > 0 ? tickMs : DEFAULT_SCHEDULER_TICK_MS
    const delay = Math.max(0, Math.min(due - currentMs(), cap))
    wakeTimer = timers.after(delay, () => {
      wakeTimer = undefined
      tick()
    })
  }

  function snapshot(items: FocusItem[], now: number, slots: SchedulerSlots | undefined): void {
    let ready = 0
    try {
      ready = readyQueue(items, deps.resolveRef, { open: pumpableState }).length
    } catch (error) {
      deps.log(`scheduler could not read the ready focus queue: ${errorMessage(error)}`)
    }
    pumpReady = ready
    const free = slots === undefined ? 0 : Math.max(0, slots.max - slots.running)
    pumpable = slots !== undefined && slots.max > 0 ? Math.min(ready, free) : 0
    const agentBusy = items.some((item) => agentOwnedState(item.state))
    if (slots === undefined || slots.max <= 0) pumpReason = ready === 0 && !agentBusy ? "no-ready" : "no-worker"
    else if (ready === 0) pumpReason = agentBusy ? "agent-in-progress" : "no-ready"
    else if (slots.running >= slots.max) pumpReason = "no-slot"
    else pumpReason = ready > 0 && pumpable === 0 ? "no-slot" : "no-ready"
    pumpReasonAt = now
  }

  function tick(): boolean {
    if (stopped) return false
    if (deps.paused?.() === true) return false
    const source: SchedulerTickSource = pendingSource ?? "ticker"
    pendingSource = undefined
    pending = false
    if (timer !== undefined) {
      timer()
      timer = undefined
    }
    try {
      const now = currentMs()
      lastTickAt = now
      ticksBySource[source] += 1
      if (!budgetOpen(now)) {
        armSignalWake()
        return false
      }
      const items = deps.listFocus()
      snapshot(items, now, readSlots())
      armSignalWake()
      return false
    } catch (error) {
      deps.log(`scheduler tick failed: ${errorMessage(error)}`)
      return false
    }
  }

  function budgetOpen(now: number): boolean {
    let paused = false
    try {
      paused = deps.budget().paused
    } catch (error) {
      deps.log(`scheduler could not read the token budget: ${errorMessage(error)}`)
      return true
    }
    if (paused) noteSkip(now, "overBudget")
    noteBudget(paused)
    return !paused
  }

  function noteBudget(paused: boolean): void {
    const state = paused ? "paused" : "open"
    if (budgetState === state) {
      budgetSuppressed += 1
      return
    }
    budgetState = state
    deps.log(paused ? SCHEDULER_PAUSE_LINE : SCHEDULER_RESUME_LINE)
  }

  function noteSkip(now: number, reason: SchedulerSkipReason): void {
    skipped[reason] += 1
    lastSkipReason = reason
    lastSkipAt = now
  }

  function readSlots(): SchedulerSlots | undefined {
    try {
      return deps.slots?.()
    } catch (error) {
      deps.log(`scheduler could not read the worker slots: ${errorMessage(error)}`)
      return undefined
    }
  }

  function dispatchability(): Map<string, FocusDispatchability> {
    const now = currentMs()
    const day = schedulerDay(now)
    const table = new Map<string, FocusDispatchability>()
    let items: FocusItem[] = []
    try {
      items = deps.listFocus()
    } catch (error) {
      deps.log(`scheduler could not read focus for dispatchability: ${errorMessage(error)}`)
      return table
    }
    const readyIds = new Set(candidateItems(items, deps.resolveRef, pumpableState).map((item) => item.id))
    const slots = readSlots()
    for (const item of items) {
      let attempts = 0
      try {
        attempts = deps.readAttempts?.(item.id, day) ?? 0
      } catch {
        attempts = 0
      }
      let why: string | null = null
      if (agentOwnedState(item.state)) why = "agent-in-progress"
      else if (!readyIds.has(item.id)) why = "not-ready"
      else if (slots === undefined || slots.max <= 0) why = "no-worker"
      else if (slots.running >= slots.max) why = "no-slot"
      table.set(item.id, {
        attempts,
        dispatchedToday: 0,
        backedOff: false,
        inFlight: false,
        whyNotDispatchable: why,
      })
    }
    return table
  }

  let ticker: SchedulerCancel | undefined
  if (tickMs > 0) ticker = timers.every(tickMs, tick)

  return {
    notify(source) {
      if (stopped) return
      if (!pending) pendingSource = source
      notified += 1
      pending = true
      if (timer !== undefined) return
      const now = currentMs()
      timer = timers.after(debounceMsFor({ debounceMs, openedAt: now }, now), fire)
    },
    tick,
    stop() {
      stopped = true
      pending = false
      cancelWake()
      if (ticker !== undefined) {
        ticker()
        ticker = undefined
      }
      if (timer === undefined) return
      timer()
      timer = undefined
    },
    stats() {
      return { notified, dispatched: 0, lastDispatchAt: null }
    },
    budget() {
      return deps.budget()
    },
    activity() {
      return {
        skipped: { ...skipped },
        ticksBySource: { ...ticksBySource },
        countersSince,
        suppressed: budgetSuppressed,
        lastSkipReason,
        lastSkipAt,
        lastTickAt,
        pump: {
          enabled: deps.slots !== undefined,
          ready: pumpReady,
          pumpable,
          pumped: 0,
          claimed: [],
          lastPumpAt: null,
          lastReason: pumpReason,
          lastReasonAt: pumpReasonAt,
          wakeFallbacks: {},
          workersStarted: 0,
          backoffFailures: 0,
          wakesToday: 0,
          wakeCap: 0,
        },
      }
    },
    dispatchability,
    readiness: () => schedulerReadinessView(deps.listFocus(), deps.resolveRef, currentMs()),
  }
}

function optionValue(value: number | (() => number) | undefined, fallback: number): number {
  return number(typeof value === "function" ? value() : value, fallback)
}

function number(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback
}

