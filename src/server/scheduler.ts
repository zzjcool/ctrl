import type { BlockedRef, FocusItem, ResolvedRef } from "../memory/focus.ts"
import {
  DEFAULT_SCHEDULER_COOLDOWN_MS,
  DEFAULT_SCHEDULER_DEBOUNCE_MS,
  DEFAULT_SCHEDULER_MAX_ATTEMPTS_PER_DAY,
  DEFAULT_SCHEDULER_TICK_MS,
  DEFAULT_SCHEDULER_TOKEN_BUDGET,
} from "../settings/defaults.ts"
import { createResumeNotifier, type ResumeNotice, type SchedulerResumeDeps } from "./focus-resume.ts"
import { bindRevisions, pendingRevisionIds, revisionsFor, type RevisionDeps } from "./scheduler-revisions.ts"
import { schedulerWorkerTask } from "./scheduler-task.ts"
import { noteFocusAttention } from "./scheduler-attention.ts"
import {
  dispatchFocus,
  fillCapacity,
  fillSkipReason,
  fillStuckFocus,
  planFillReady,
  pruneCooldowns,
  type FillCandidate,
  type FillPlan,
  type FillRunContext,
} from "./scheduler-fill.ts"
import { systemSchedulerTimers, type SchedulerCancel, type SchedulerTimers } from "./scheduler-timers.ts"
import { createQuotaEscalator, exhaustedReady, type QuotaEscalator } from "./scheduler-quota.ts"
import { SCHEDULER_BUDGET_SPENT_REASON, schedulerBudgetState } from "../kernel/schedule/budget.ts"
import { debounceMsFor } from "../kernel/schedule/debounce.ts"
import {
  SCHEDULER_ATTEMPT_PREFIX,
  SCHEDULER_DISPATCH_PREFIX,
  SCHEDULER_FAILURE_PREFIX,
  schedulerAttemptKey,
  schedulerDay,
  schedulerDispatchKey,
  schedulerExhaustedNote,
  schedulerExhaustedWhy,
  schedulerFailureKey,
} from "../kernel/schedule/keys.ts"
import {
  SCHEDULER_TICK_SOURCES,
  type SchedulerBudgetState,
  type SchedulerDispatchPath,
  type SchedulerPumpReason,
  type SchedulerTickSource,
} from "../kernel/focus/types.ts"
import {
  agentOwnedState,
  awaitsCheckVerification,
  candidateItems,
  earliestSignalDue,
  goalsHeldByChildren,
  parentOf,
  pumpableState,
  readyQueue,
  schedulableState,
  schedulerReasons,
  unlockedBy,
} from "../kernel/schedule/readiness.ts"
import type { FocusNoticeKind } from "../kernel/events/notice.ts"
import { errorMessage } from "../shared/strings.ts"
import { schedulerReadinessView, type SchedulerReadinessView } from "./scheduler-readiness.ts"

export { FOCUS_OUTCOME_MARKER } from "./focus-outcome-marker.ts"
export {
  FOCUS_ALREADY_DELIVERED,
  FOCUS_BACKGROUND_HEAD,
  FOCUS_NO_ACCEPT_LINE,
  SCHEDULER_UNLOCK_LINES,
  SCHEDULER_WORKER_PREFIX,
  focusOutcomeTaskLines,
  schedulerWorkerTask,
} from "./scheduler-task.ts"

export {
  DEFAULT_SCHEDULER_COOLDOWN_MS,
  DEFAULT_SCHEDULER_DEBOUNCE_MS,
  DEFAULT_SCHEDULER_MAX_ATTEMPTS_PER_DAY,
  DEFAULT_SCHEDULER_TICK_MS,
  DEFAULT_SCHEDULER_TOKEN_BUDGET,
} from "../settings/defaults.ts"

export type { SchedulerBudgetState, SchedulerDispatchPath, SchedulerPumpReason, SchedulerTickSource }
export type { SchedulerDebounceWindow } from "../kernel/schedule/debounce.ts"
export type { SchedulerCancel, SchedulerTimers } from "./scheduler-timers.ts"
export type { BlockedRef, FocusEvidence, FocusItem, ResolvedRef } from "../memory/focus.ts"

export {
  SCHEDULER_PREFIX,
  SCHEDULER_SKIP_JOB_LINE,
  SCHEDULER_SKIP_LINE,
  SCHEDULER_TIDY_PREFIX,
  schedulerIdleLine,
  schedulerMessage,
  schedulerSkipLine,
  schedulerTidyMessage,
} from "../kernel/schedule/lines.ts"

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

export { debounceMsFor } from "../kernel/schedule/debounce.ts"

export {
  SCHEDULER_ATTEMPT_PREFIX,
  SCHEDULER_DISPATCH_PREFIX,
  SCHEDULER_FAILURE_PREFIX,
  schedulerAttemptKey,
  schedulerDay,
  schedulerDispatchKey,
  schedulerExhaustedNote,
  schedulerExhaustedWhy,
  schedulerFailureKey,
} from "../kernel/schedule/keys.ts"

export { SCHEDULER_BUDGET_SPENT_REASON, schedulerBudgetState } from "../kernel/schedule/budget.ts"

export { SCHEDULER_TICK_SOURCES } from "../kernel/focus/types.ts"

export const DEFAULT_SCHEDULER_PUMP_BACKOFF_FAILURES = 2

export const DEFAULT_SCHEDULER_PUMP_WAKES_PER_DAY = 12

export const SCHEDULER_PUMP_CLAIM_MS = 1_800_000

export const SCHEDULER_PAUSE_LINE = `scheduler paused — the ${SCHEDULER_BUDGET_SPENT_REASON}`

export const SCHEDULER_RESUME_LINE = "scheduler resumed — the daily token budget is available"

export type SchedulerSource = "turn" | "job" | "proposal" | "focus"

export interface SchedulerTickCounts {
  turn: number
  job: number
  focus: number
  proposal: number
  ticker: number
}

export type SchedulerDispatch = (focusId: string, task: string, path?: SchedulerDispatchPath) => string | undefined | Promise<string | undefined>

export interface SchedulerAttention {
  focusId: string
  kind: FocusNoticeKind
  title: string
  summary: string
  day?: string
}

export interface SchedulerDeps extends RevisionDeps {
  now?: () => number
  timers?: SchedulerTimers
  listFocus: () => FocusItem[]
  resolveRef: (ref: BlockedRef) => ResolvedRef
  budget: () => SchedulerBudgetState
  dispatch?: SchedulerDispatch
  selfEditBusy?: () => boolean
  jobAlive?: (jobId: string) => boolean
  noteAttention?: (input: SchedulerAttention) => void
  clearAttention?: (focusId: string) => void
  resume?: SchedulerResumeDeps
  noteResume?: (notice: ResumeNotice) => void
  log: (line: string) => void
  readAttempts: (focusId: string, day: string) => number
  writeAttempts: (focusId: string, day: string, n: number) => void
  markExhausted: (focusId: string, why: string) => void
  slots?: () => SchedulerSlots
  readFailures?: (focusId: string, day: string) => number
  writeFailures?: (focusId: string, day: string, n: number) => void
  readDispatches?: (focusId: string, day: string) => number
  writeDispatches?: (focusId: string, day: string, n: number) => void
  clearExhausted?: (focusId: string) => void
  settleDependencies?: () => void
  probeConditions?: () => void | Promise<void>
  verifyReviews?: () => void | Promise<void>
  paused?: () => boolean
}

export interface SchedulerOptions {
  debounceMs?: number | (() => number)
  cooldownMs?: number | (() => number)
  maxAttemptsPerDay?: number | (() => number)
  pumpBackoff?: number | (() => number)
  pumpWakesPerDay?: number | (() => number)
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

export const FOCUS_NOT_DISPATCHABLE_REASONS = [
  "agent-in-progress",
  "not-ready",
  "in-flight",
  "attempts-exhausted",
  "backed-off",
  "no-worker",
  "no-slot",
] as const

export type FocusNotDispatchableReason = (typeof FOCUS_NOT_DISPATCHABLE_REASONS)[number]

export interface FocusDispatchability {
  attempts: number
  dispatchedToday: number
  backedOff: boolean
  inFlight: boolean
  whyNotDispatchable: FocusNotDispatchableReason | null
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

export { schedulerDispatchPath } from "./scheduler-task.ts"

export { noteFocusAttention, schedulerAttentionNote } from "./scheduler-attention.ts"

export function createScheduler(deps: SchedulerDeps, opts: SchedulerOptions = {}): Scheduler {
  const currentCooldownMs = (): number => Math.max(0, optionValue(opts.cooldownMs, DEFAULT_SCHEDULER_COOLDOWN_MS))
  const currentMaxAttempts = (): number => {
    const attempts = Math.max(0, Math.trunc(optionValue(opts.maxAttemptsPerDay, DEFAULT_SCHEDULER_MAX_ATTEMPTS_PER_DAY)))
    return attempts === 0 ? Number.POSITIVE_INFINITY : attempts
  }
  const currentBackoff = (): number =>
    Math.max(0, Math.trunc(optionValue(opts.pumpBackoff, DEFAULT_SCHEDULER_PUMP_BACKOFF_FAILURES)))
  const currentWakesPerDay = (): number =>
    Math.max(0, Math.trunc(optionValue(opts.pumpWakesPerDay, DEFAULT_SCHEDULER_PUMP_WAKES_PER_DAY)))
  const currentMs = deps.now ?? Date.now
  const timers = deps.timers ?? systemSchedulerTimers
  const debounceMs = Math.max(0, Math.trunc(optionValue(opts.debounceMs, DEFAULT_SCHEDULER_DEBOUNCE_MS)))

  let timer: SchedulerCancel | undefined
  let pending = false
  let stopped = false
  let notified = 0
  let dispatched = 0
  let lastDispatchAt: number | null = null
  let pendingSource: SchedulerSource | undefined
  const claims = new Map<string, PumpClaim>()
  const lastFocusDispatchAt = new Map<string, number>()
  let awaitingWorker = 0
  let pumped = 0
  let workersStarted = 0
  let lastPumpAt: number | null = null
  let pumpReason: SchedulerPumpReason | null = null
  let pumpReasonAt: number | null = null
  const wakeFallbacks: Partial<Record<SchedulerPumpReason, number>> = {}
  let pumpReady = 0
  let pumpable = 0
  let budgetSuppressed = 0
  let budgetState = "open"
  const countersSince = currentMs()
  const skipped: SchedulerSkipCounts = { turnRunning: 0, jobRunning: 0, overBudget: 0, cooldown: 0, other: 0 }
  const ticksBySource: SchedulerTickCounts = { turn: 0, job: 0, focus: 0, proposal: 0, ticker: 0 }
  let lastSkipReason: SchedulerSkipReason | null = null
  let lastSkipAt: number | null = null
  let lastTickAt: number | null = null
  let wakeTimer: SchedulerCancel | undefined
  const escalateQuota = quotaEscalatorFor(deps, currentMaxAttempts, currentBackoff)
  const noteResume = deps.resume === undefined ? undefined : deps.noteResume
  const noteIdleDoing =
    deps.resume === undefined || noteResume === undefined
      ? (): false => false
      : createResumeNotifier({
          resume: deps.resume,
          now: () => currentMs(),
          note: noteResume,
          log: deps.log,
        })

  function fire(): void {
    timer = undefined
    if (stopped || !pending) return
    tick()
  }

  function settleDependencies(): void {
    const settle = deps.settleDependencies
    if (settle === undefined) return
    try {
      settle()
    } catch (error) {
      deps.log(`scheduler could not settle the dead focus dependencies: ${errorMessage(error)}`)
    }
  }

  function probeConditions(): void {
    const probe = deps.probeConditions
    if (probe === undefined) return
    void settleProbe(probe, "scheduler could not probe the focus conditions")
  }

  function verifyReviews(): void {
    const verify = deps.verifyReviews
    if (verify === undefined) return
    void settleProbe(verify, "scheduler could not verify the review focuses")
  }

  function settleProbe(probe: () => void | Promise<void>, label: string): Promise<void> | undefined {
    try {
      const pending = probe()
      if (typeof pending === "object" && pending !== null && "catch" in pending) {
        return (pending as Promise<unknown>).then(
          () => undefined,
          (error: unknown) => {
            deps.log(`${label}: ${errorMessage(error)}`)
          },
        )
      }
    } catch (error) {
      deps.log(`${label}: ${errorMessage(error)}`)
    }
    return undefined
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
      settleDependencies()
      probeConditions()
      verifyReviews()
      noteIdleDoing({ listFocus: deps.listFocus, now, source })
      if (!budgetOpen(now)) {
        armSignalWake()
        return false
      }
      const outcome = pumpOnce(now, source)
      armSignalWake()
      return outcome === "worker"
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

  function pumpOnce(now: number, source: SchedulerTickSource): PumpOutcome {
    if (deps.slots === undefined) return "none"
    try {
      return fillSlots(now, source)
    } catch (error) {
      deps.log(`scheduler pump failed: ${errorMessage(error)}`)
      return "none"
    }
  }

  function fillSlots(now: number, source: SchedulerTickSource): PumpOutcome {
    const items = deps.listFocus()
    releaseClaims(now)
    pruneCooldowns(lastFocusDispatchAt, now, currentCooldownMs())
    const verifyWired = deps.verifyReviews !== undefined
    const ready = readyQueue(items, deps.resolveRef, { open: pumpableState }).filter(
      (item) => !(verifyWired && awaitsCheckVerification(item)),
    )
    if (ready.length === 0) {
      const reason: SchedulerPumpReason = items.some((item) => agentOwnedState(item.state)) ? "agent-in-progress" : "no-ready"
      notePump(now, reason, 0, 0)
      return "none"
    }
    const day = schedulerDay(now)
    const plan = planFillReady({
      ready,
      day,
      now,
      maxAttempts: currentMaxAttempts(),
      backoff: currentBackoff(),
      selfEditBusy: deps.selfEditBusy?.() === true,
      claimed: (id) => claims.has(id),
      attemptsOf: (id, today) => deps.readAttempts(id, today),
      failuresOf: failuresFor,
      cooling: focusInsideCooldown,
    })
    pumpable = plan.candidates.length
    escalateQuota(day, exhaustedReady(ready, day, (id, today) => deps.readAttempts(id, today), currentMaxAttempts()), ready.length)
    const slots = deps.slots?.() ?? { running: 0, max: 0 }
    if (plan.candidates.length === 0) {
      const reason = fillSkipReason(plan)
      notePump(now, reason, ready.length, 0)
      if (reason !== "all-exhausted") {
        noteFocusAttention(deps, reason, fillStuckFocus(plan), ready.length, currentMaxAttempts(), currentBackoff(), day)
      }
      return "none"
    }
    const blocked = slotBlocker(slots)
    if (blocked !== undefined) {
      notePump(now, blocked, ready.length, plan.candidates.length)
      return "none"
    }
    return fillCandidates(now, source, { items, slots, day, ready: ready.length, plan })
  }

  function fillCandidates(now: number, source: SchedulerTickSource, fill: FillRunContext): PumpOutcome {
    const { items, slots, day, ready, plan } = fill
    const capacity = fillCapacity(slots, awaitingWorker)
    let started = 0
    let failed = false
    let selfEditStarted = false
    for (const candidate of plan.candidates) {
      if (started >= capacity) break
      if (candidate.path === "self-edit" && (selfEditStarted || deps.selfEditBusy?.() === true)) continue
      const outcome = startCandidate(now, source, { items, slots, day, ready, plan, candidate })
      if (outcome === "worker") started += 1
      else if (outcome === "failed") failed = true
      if (candidate.path === "self-edit" && outcome === "worker") selfEditStarted = true
    }
    if (started === 0 && failed) notePump(now, "dispatch-failed", ready, plan.candidates.length)
    return started === 0 ? "none" : "worker"
  }

  function startCandidate(
    now: number,
    source: SchedulerTickSource,
    input: FillRunContext & { candidate: FillCandidate },
  ): "worker" | "failed" {
    const { items, slots, day, ready, plan, candidate } = input
    const { item, path } = candidate
    const used = deps.readAttempts(item.id, day)
    const revisions = revisionsFor(deps, item.id, deps.log)
    const task = schedulerWorkerTask(item, unlockedBy(items, item.id), parentOf(items, item), revisions)
    const attempt = dispatchFocus({ dispatch: deps.dispatch, log: deps.log, focusId: item.id, task, path })
    if (typeof attempt === "string") {
      startWorker(now, source, day, item, attempt, slots, used, ready, pendingRevisionIds(revisions))
      return "worker"
    }
    if (attempt === undefined) {
      noteFailure(item.id, day, false)
      deps.log(`scheduler pump could not start a worker for ${item.id} — it stays ready for the next tick`)
      return "failed"
    }
    awaitWorker(now, day, item, used, ready, plan.candidates.length, attempt, pendingRevisionIds(revisions))
    return "worker"
  }

  function awaitWorker(
    now: number,
    day: string,
    item: FocusItem,
    used: number,
    ready: number,
    free: number,
    pending: Promise<string | undefined>,
    revisionIds: readonly string[],
  ): PumpOutcome {
    const claim: PumpClaim = { at: now, pending: true }
    claims.set(item.id, claim)
    awaitingWorker += 1
    const settle = (jobId: string | undefined): void => {
      const owned = claims.get(item.id) === claim && claim.settled !== true
      settleClaim(claim)
      if (!owned) return
      if (jobId !== undefined) {
        const slots = readSlots()
        startWorker(currentMs(), "ticker", day, item, jobId, slots, used, ready, revisionIds)
        return
      }
      claims.delete(item.id)
      noteFailure(item.id, day, false)
      notePump(currentMs(), "dispatch-failed", ready, free)
      deps.log(`scheduler pump could not start a worker for ${item.id} — it stays ready for the next tick`)
    }
    void pending.then(
      (jobId) => {
        settle(typeof jobId === "string" && jobId.trim() !== "" ? jobId : undefined)
      },
      (error) => {
        deps.log(`scheduler pump could not start a worker for ${item.id}: ${errorMessage(error)}`)
        settle(undefined)
      },
    )
    return "worker"
  }

  function readSlots(): SchedulerSlots {
    try {
      return deps.slots?.() ?? { running: 0, max: 0 }
    } catch {
      return { running: 0, max: 0 }
    }
  }

  function startWorker(
    now: number,
    source: SchedulerTickSource,
    day: string,
    item: FocusItem,
    jobId: string,
    slots: SchedulerSlots,
    used: number,
    ready: number,
    revisionIds: readonly string[],
  ): PumpOutcome {
    const maxAttempts = currentMaxAttempts()
    claims.set(item.id, { at: now, jobId })
    bindRevisions(deps, item.id, jobId, revisionIds, deps.log)
    pumped += 1
    workersStarted += 1
    lastPumpAt = now
    lastDispatchAt = now
    lastFocusDispatchAt.set(item.id, now)
    dispatched += 1
    pumpReason = null
    pumpReasonAt = now
    pumpReady = ready
    try {
      deps.writeAttempts(item.id, day, used + 1)
      noteQuota(item.id, used + 1, maxAttempts)
      noteWorker(item.id, day)
      deps.clearAttention?.(item.id)
    } catch (error) {
      deps.log(`scheduler pump could not record the attempt for ${item.id}: ${errorMessage(error)}`)
    }
    const cap = Number.isFinite(maxAttempts) ? String(maxAttempts) : "∞"
    deps.log(
      `scheduler pump started worker ${jobId} on ${item.id} from ${source} (slot ${slots.running}/${slots.max}, attempt ${used + 1}/${cap})`,
    )
    return "worker"
  }

  function notePump(now: number, reason: SchedulerPumpReason, ready: number, free: number): void {
    pumpReason = reason
    pumpReasonAt = now
    pumpReady = Math.max(0, Math.trunc(ready))
    pumpable = Math.max(0, Math.trunc(free))
    if (reason === "cooldown") noteSkip(now, "cooldown")
    if (reason === "dispatch-failed") noteSkip(now, "other")
    try {
      const slots = deps.slots?.()
      const slotText = slots === undefined ? "slot unknown" : `slot ${slots.running}/${slots.max}`
      deps.log(`scheduler pump skipped: ${reason} (${pumpReady} ready, ${pumpable} pumpable, ${slotText})`)
    } catch (error) {
      deps.log(`scheduler pump could not read the slots: ${errorMessage(error)}`)
    }
  }

  function focusInsideCooldown(id: string, now: number): boolean {
    const at = lastFocusDispatchAt.get(id)
    return at !== undefined && now - at < currentCooldownMs()
  }

  function settleClaim(claim: PumpClaim): boolean {
    if (claim.settled === true) return false
    claim.settled = true
    if (claim.pending === true) awaitingWorker = Math.max(0, awaitingWorker - 1)
    return true
  }

  function releaseClaims(now: number): void {
    for (const [id, claim] of [...claims]) {
      if (claim.jobId !== undefined && jobAlive(claim.jobId) === false) {
        claims.delete(id)
        deps.log(`scheduler pump claim released — worker ${claim.jobId} for ${id} is gone`)
        continue
      }
      if (now - claim.at < SCHEDULER_PUMP_CLAIM_MS) continue
      claims.delete(id)
      settleClaim(claim)
      deps.log(`scheduler pump claim expired after ${SCHEDULER_PUMP_CLAIM_MS}ms — ${id} released unsettled`)
    }
  }

  function jobAlive(jobId: string): boolean {
    try {
      return deps.jobAlive?.(jobId) ?? true
    } catch {
      return true
    }
  }

  function claimAlive(claim: PumpClaim): boolean {
    return claim.jobId === undefined ? true : jobAlive(claim.jobId)
  }

  function slotBlocker(slots: SchedulerSlots): SchedulerPumpReason | undefined {
    if (slots.max <= 0) return "no-worker"
    if (slots.running >= slots.max) return "no-slot"
    return undefined
  }

  function failuresFor(focusId: string, day: string): number {
    const read = deps.readFailures
    if (read === undefined) return 0
    try {
      return Math.max(0, Math.trunc(read(focusId, day)))
    } catch {
      return 0
    }
  }

  function focusDispatchability(): Map<string, FocusDispatchability> {
    const now = currentMs()
    const day = schedulerDay(now)
    const table = new Map<string, FocusDispatchability>()
    const items = deps.listFocus()
    const open = deps.slots === undefined ? schedulableState : pumpableState
    const readyIds = new Set(candidateItems(items, deps.resolveRef, open).map((item) => item.id))
    const maxAttempts = currentMaxAttempts()
    const limitFailures = currentBackoff()
    let slots: SchedulerSlots | undefined
    try {
      slots = deps.slots?.()
    } catch {
      slots = undefined
    }
    for (const item of items) {
      const attempts = deps.readAttempts(item.id, day)
      const failures = failuresFor(item.id, day)
      const backedOff = limitFailures > 0 && failures >= limitFailures
      const claim = claims.get(item.id)
      const inFlight = claim !== undefined && claimAlive(claim)
      let why: FocusNotDispatchableReason | null = null
      if (agentOwnedState(item.state)) why = "agent-in-progress"
      else if (!readyIds.has(item.id)) why = "not-ready"
      else if (inFlight) why = "in-flight"
      else if (attempts >= maxAttempts) why = "attempts-exhausted"
      else if (backedOff) why = "backed-off"
      else if (slots === undefined || slots.max <= 0) why = "no-worker"
      else if (slots.running >= slots.max) why = "no-slot"
      table.set(item.id, {
        attempts,
        dispatchedToday: dispatchesFor(item.id, day),
        backedOff,
        inFlight,
        whyNotDispatchable: why,
      })
    }
    return table
  }

  function noteWorker(focusId: string, day: string): void {
    if (deps.writeDispatches === undefined) return
    try {
      deps.writeDispatches(focusId, day, dispatchesFor(focusId, day) + 1)
    } catch (error) {
      deps.log(`scheduler could not record the worker dispatch for ${focusId}: ${errorMessage(error)}`)
    }
  }

  function dispatchesFor(focusId: string, day: string): number {
    const read = deps.readDispatches
    if (read === undefined) return 0
    try {
      return Math.max(0, Math.trunc(read(focusId, day)))
    } catch {
      return 0
    }
  }

  function noteFailure(focusId: string, day: string, ok: boolean): void {
    if (deps.writeFailures === undefined) return
    try {
      deps.writeFailures(focusId, day, ok ? 0 : failuresFor(focusId, day) + 1)
    } catch (error) {
      deps.log(`scheduler could not record the failure count for ${focusId}: ${errorMessage(error)}`)
    }
  }

  function noteQuota(focusId: string, used: number, maxAttempts: number): void {
    try {
      if (used >= maxAttempts) deps.markExhausted(focusId, schedulerExhaustedWhy(maxAttempts))
      else deps.clearExhausted?.(focusId)
    } catch (error) {
      deps.log(`scheduler could not record the quota note for ${focusId}: ${errorMessage(error)}`)
    }
  }

  function noteSkip(now: number, reason: SchedulerSkipReason): void {
    skipped[reason] += 1
    lastSkipReason = reason
    lastSkipAt = now
  }

  const tickMs = Math.max(0, Math.trunc(number(opts.tickMs, DEFAULT_SCHEDULER_TICK_MS)))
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
      return { notified, dispatched, lastDispatchAt }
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
          pumped,
          claimed: [...claims.keys()].sort(),
          lastPumpAt,
          lastReason: pumpReason,
          lastReasonAt: pumpReasonAt,
          wakeFallbacks: { ...wakeFallbacks },
          workersStarted,
          backoffFailures: currentBackoff(),
          wakesToday: 0,
          wakeCap: currentWakesPerDay(),
        },
      }
    },
    dispatchability: () => focusDispatchability(),
    readiness: () => schedulerReadinessView(deps.listFocus(), deps.resolveRef, currentMs()),
  }
}

const quotaEscalatorFor = (deps: SchedulerDeps, maxAttempts: () => number, backoff: () => number): QuotaEscalator =>
  createQuotaEscalator({ sink: deps, maxAttempts, backoff, log: deps.log })

interface PumpClaim {
  at: number
  jobId?: string
  pending?: boolean
  settled?: boolean
}

type PumpOutcome = "worker" | "none"

function optionValue(value: number | (() => number) | undefined, fallback: number): number {
  return number(typeof value === "function" ? value() : value, fallback)
}

function number(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback
}
