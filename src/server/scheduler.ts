import { evaluateBlocked } from "../memory/focus.ts"
import type { BlockedRef, FocusItem, ResolvedRef } from "../memory/focus.ts"

export type { BlockedRef, FocusItem, ResolvedRef } from "../memory/focus.ts"

export const SCHEDULER_PREFIX = "[ctrl] 下一步："

export const SCHEDULER_ATTEMPT_PREFIX = "sched"

export const DEFAULT_SCHEDULER_DEBOUNCE_MS = 2_000
export const DEFAULT_SCHEDULER_COOLDOWN_MS = 60_000
export const DEFAULT_SCHEDULER_MAX_ATTEMPTS_PER_DAY = 3

export const DEFAULT_SCHEDULER_PUMP_TOKEN_BUDGET = 250_000

export const DEFAULT_SCHEDULER_PUMP_BACKOFF_FAILURES = 2

export const SCHEDULER_PUMP_PREFIX = "[ctrl] 槽位空了："

export const SCHEDULER_PUMP_ITEMS_MAX = 5

export const SCHEDULER_FAILURE_PREFIX = "schedfail"

export const DEFAULT_SCHEDULER_PUMP_WAKES_PER_DAY = 12

export const SCHEDULER_PUMP_CLAIM_MS = 1_800_000

export const DEFAULT_SCHEDULER_TICK_MS = 300_000

export const SCHEDULER_SKIP_LOG_MS = 600_000

export const SCHEDULER_SKIP_LINE = "scheduler skipped: turn or job running"

export const SCHEDULER_SKIP_JOB_LINE = "scheduler skipped: job running"

export const SCHEDULER_TICK_SOURCES = ["turn", "job", "focus", "proposal", "ticker"] as const

export const DEFAULT_SCHEDULER_TOKEN_BUDGET = 1_000_000

export const SCHEDULER_BUDGET_SPENT_REASON = "daily token budget is spent"

export const SCHEDULER_PAUSE_LINE = `scheduler paused — the ${SCHEDULER_BUDGET_SPENT_REASON}`

export const SCHEDULER_RESUME_LINE = "scheduler resumed — the daily token budget is available"

export const SCHEDULER_UNLOCK_LINES = 3

export type SchedulerSource = "turn" | "job" | "proposal" | "focus"

export type SchedulerTickSource = (typeof SCHEDULER_TICK_SOURCES)[number]

export interface SchedulerTickCounts {
  turn: number
  job: number
  focus: number
  proposal: number
  ticker: number
}

export interface SchedulerDeps {
  now?: () => number
  listFocus: () => FocusItem[]
  resolveRef: (ref: BlockedRef) => ResolvedRef
  turnRunning: () => boolean
  jobRunning: () => boolean
  budget: () => SchedulerBudgetState
  start: (text: string, settled: (ok: boolean) => void) => boolean
  log: (line: string) => void
  readAttempts: (focusId: string, day: string) => number
  writeAttempts: (focusId: string, day: string, n: number) => void
  markExhausted: (focusId: string, why: string) => void
  slots?: () => SchedulerSlots
  readFailures?: (focusId: string, day: string) => number
  writeFailures?: (focusId: string, day: string, n: number) => void
  clearExhausted?: (focusId: string) => void
}

export interface SchedulerOptions {
  debounceMs?: number | (() => number)
  cooldownMs?: number | (() => number)
  maxAttemptsPerDay?: number | (() => number)
  pumpTokenBudget?: number | (() => number)
  pumpBackoff?: number | (() => number)
  pumpWakesPerDay?: number | (() => number)
  tickMs?: number
}

export interface SchedulerStats {
  notified: number
  dispatched: number
  lastDispatchAt: number | null
}

export type SchedulerHeldReason = "turnRunning" | "jobRunning"

export type SchedulerSkipReason = SchedulerHeldReason | "overBudget" | "cooldown" | "other"

export interface SchedulerSkipCounts {
  turnRunning: number
  jobRunning: number
  overBudget: number
  cooldown: number
  other: number
}

export type SchedulerPumpReason =
  | "no-ready"
  | "turn-running"
  | "already-pumping"
  | "cooldown"
  | "budget-stop"
  | "wake-cap"
  | "no-slot"
  | "all-exhausted"
  | "backed-off"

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
  tokenBudget: number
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

export interface SchedulerBudgetState {
  paused: boolean
  reason: string | null
  todayTokens: number
  todayBillableTokens: number
  budget: number
}

export interface Scheduler {
  notify(source: SchedulerSource): void
  tick(): boolean
  stop(): void
  stats(): SchedulerStats
  budget(): SchedulerBudgetState
  activity(): SchedulerActivity
}

export function schedulerSkipLine(reason: SchedulerHeldReason, source: SchedulerTickSource): string {
  const line = reason === "turnRunning" ? SCHEDULER_SKIP_LINE : SCHEDULER_SKIP_JOB_LINE
  return `${line} (from ${source})`
}

export function schedulerBudgetState(
  todayTokens: number,
  todayBillableTokens: number,
  budget: number,
): SchedulerBudgetState {
  const used = Math.max(0, Math.trunc(todayBillableTokens))
  const limit = Math.max(0, Math.trunc(budget))
  const paused = limit > 0 && used >= limit
  return {
    paused,
    reason: paused ? SCHEDULER_BUDGET_SPENT_REASON : null,
    todayTokens: Math.max(0, Math.trunc(todayTokens)),
    todayBillableTokens: used,
    budget: limit,
  }
}

export function schedulerDay(at: number): string {
  const when = new Date(at)
  const month = String(when.getMonth() + 1).padStart(2, "0")
  const day = String(when.getDate()).padStart(2, "0")
  return `${when.getFullYear()}-${month}-${day}`
}

export function schedulerAttemptKey(focusId: string, day: string): string {
  return `${SCHEDULER_ATTEMPT_PREFIX}:${focusId}:${day}`
}

export function schedulerExhaustedWhy(maxAttempts: number): string {
  return `今日自动调度 ${maxAttempts} 次未完成，明天自动重试`
}

export function schedulerFailureKey(focusId: string, day: string): string {
  return `${SCHEDULER_FAILURE_PREFIX}:${focusId}:${day}`
}

export function schedulerExhaustedNote(text: string): boolean {
  return /^今日自动调度 \d+ 次未完成，明天自动重试$/u.test(text.trim())
}

export function schedulerPumpMessage(items: FocusItem[], slots: SchedulerSlots): string {
  const free = Math.max(0, Math.trunc(slots.max) - Math.trunc(slots.running))
  const lines = [`${SCHEDULER_PUMP_PREFIX}空闲 worker 槽位 ${free}/${Math.max(0, Math.trunc(slots.max))}，这些 focus 已经 ready：`]
  for (const item of items.slice(0, SCHEDULER_PUMP_ITEMS_MAX)) lines.push(`- ${item.id}：${oneLine(item.text)}`)
  lines.push("", "自己判断先推进哪一条，按上下文取舍；没有值得做的就说明原因，不要硬做。")
  return lines.join("\n")
}

export function schedulableState(state: FocusItem["state"]): boolean {
  return state === "open" || state === "doing"
}

export function unlockedBy(items: FocusItem[], id: string): FocusItem[] {
  return items.filter(
    (item) =>
      item.id !== id &&
      !isTerminal(item.state) &&
      (item.blockedBy ?? []).some((ref) => ref.kind === "focus" && ref.id === id),
  )
}

export interface SchedulerReadiness {
  ready: FocusItem[]
  waiting: FocusItem[]
}

function readyCandidates(items: FocusItem[], resolve: (ref: BlockedRef) => ResolvedRef): FocusItem[] {
  return items.filter((item) => schedulableState(item.state) && isReady(item, resolve))
}

export function schedulerReadiness(
  items: FocusItem[],
  resolve: (ref: BlockedRef) => ResolvedRef,
): SchedulerReadiness {
  const ready = readyCandidates(items, resolve)
  const readyIds = new Set(ready.map((item) => item.id))
  const waiting = items.filter((item) => !isTerminal(item.state) && !readyIds.has(item.id))
  return { ready, waiting }
}

export function pickNext(
  items: FocusItem[],
  resolve: (ref: BlockedRef) => ResolvedRef,
  attemptsOf: (id: string) => number,
  maxAttempts: number,
  blocked?: (id: string) => boolean,
): FocusItem | undefined {
  const candidates = rankReady(items, resolve, attemptsOf).filter(
    (candidate) => candidate.attempts < maxAttempts && blocked?.(candidate.item.id) !== true,
  )
  return candidates[0]?.item
}

function rankReady(
  items: FocusItem[],
  resolve: (ref: BlockedRef) => ResolvedRef,
  attemptsOf: (id: string) => number,
): Array<{ item: FocusItem; unlocks: number; attempts: number }> {
  const candidates = readyCandidates(items, resolve).map((item) => ({
    item,
    unlocks: unlockedBy(items, item.id).length,
    attempts: attemptsOf(item.id),
  }))
  candidates.sort((a, b) => {
    if (a.unlocks !== b.unlocks) return b.unlocks - a.unlocks
    const doing = Number(b.item.state === "doing") - Number(a.item.state === "doing")
    if (doing !== 0) return doing
    const updated = a.item.updatedAt.localeCompare(b.item.updatedAt)
    if (updated !== 0) return updated
    return a.item.id.localeCompare(b.item.id)
  })
  return candidates
}

export function schedulerReasons(refs: ResolvedRef[]): string[] {
  if (refs.length === 0) return ["没有依赖"]
  if (refs.some((ref) => !ref.met)) return []
  return [`依赖刚满足：${refs.map(refPhrase).join("，")}`]
}

export function schedulerMessage(item: FocusItem, unlocked: FocusItem[], reasons: string[]): string {
  const lines = [`${SCHEDULER_PREFIX}${oneLine(item.text)}`]
  const reason = reasons.length === 0 ? "依赖已满足" : reasons.join("，")
  lines.push("", `为什么现在能做：${reason}`)
  if (unlocked.length > 0) {
    const texts = unlocked.slice(0, SCHEDULER_UNLOCK_LINES).map((entry) => oneLine(entry.text))
    lines.push("", `做完能解锁：${texts.join("、")}`)
  }
  return lines.join("\n")
}

export function dispatchableToday(
  ready: FocusItem[],
  attemptsOf: (id: string) => number,
  maxAttemptsPerDay: number,
  blocked?: (id: string) => boolean,
): number {
  return ready.filter((item) => attemptsOf(item.id) < maxAttemptsPerDay && blocked?.(item.id) !== true).length
}

export function schedulerIdleLine(
  ready: number,
  waiting: number,
  top: { kind: string; count: number } | undefined,
  dispatchable?: number,
): string {
  const suffix = top === undefined ? "" : ` (top: ${top.kind} × ${top.count})`
  const readyText =
    dispatchable === undefined
      ? `${idleCount(ready)} ready`
      : `${idleCount(ready)} ready (${idleCount(dispatchable)} dispatchable today)`
  return `scheduler idle — ${readyText}, ${idleCount(waiting)} waiting${suffix}`
}

export function createScheduler(deps: SchedulerDeps, opts: SchedulerOptions = {}): Scheduler {
  const currentDebounceMs = (): number =>
    Math.max(0, Math.trunc(optionValue(opts.debounceMs, DEFAULT_SCHEDULER_DEBOUNCE_MS)))
  const currentCooldownMs = (): number => Math.max(0, optionValue(opts.cooldownMs, DEFAULT_SCHEDULER_COOLDOWN_MS))
  const currentMaxAttempts = (): number => {
    const attempts = Math.max(0, Math.trunc(optionValue(opts.maxAttemptsPerDay, DEFAULT_SCHEDULER_MAX_ATTEMPTS_PER_DAY)))
    return attempts === 0 ? Number.POSITIVE_INFINITY : attempts
  }
  const currentPumpBudget = (): number =>
    Math.max(0, Math.trunc(optionValue(opts.pumpTokenBudget, DEFAULT_SCHEDULER_PUMP_TOKEN_BUDGET)))
  const currentBackoff = (): number =>
    Math.max(0, Math.trunc(optionValue(opts.pumpBackoff, DEFAULT_SCHEDULER_PUMP_BACKOFF_FAILURES)))
  const currentWakesPerDay = (): number =>
    Math.max(0, Math.trunc(optionValue(opts.pumpWakesPerDay, DEFAULT_SCHEDULER_PUMP_WAKES_PER_DAY)))
  const currentMs = deps.now ?? Date.now

  let timer: ReturnType<typeof setTimeout> | undefined
  let pending = false
  let stopped = false
  let notified = 0
  let dispatched = 0
  let lastDispatchAt: number | null = null
  let lastSkipLogAt: number | null = null
  let pendingSource: SchedulerSource | undefined
  const claimed = new Set<string>()
  let pumping = false
  let pumpStartedAt: number | null = null
  let pumpDay = ""
  let pumpWakes = 0
  let pumped = 0
  let lastPumpAt: number | null = null
  let pumpReason: SchedulerPumpReason | null = null
  let pumpReasonAt: number | null = null
  let pumpReady = 0
  let pumpable = 0
  const logGate: SchedulerLogGate = { states: new Map([[SCHEDULER_LOG_BUDGET, "open"]]), suppressed: 0 }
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

  function tick(): boolean {
    if (stopped) return false
    const source: SchedulerTickSource = pendingSource ?? "ticker"
    pendingSource = undefined
    pending = false
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
    try {
      const now = currentMs()
      lastTickAt = now
      ticksBySource[source] += 1
      if (dispatchOnce(now, source)) return true
      return pumpOnce(now, source)
    } catch (error) {
      deps.log(`scheduler tick failed: ${errorMessage(error)}`)
      return false
    }
  }

  function dispatchOnce(now: number, source: SchedulerTickSource): boolean {
    const held = heldReason()
    if (held !== undefined) {
      noteHeld(now, held, source)
      return false
    }
    logGate.states.delete(SCHEDULER_LOG_SKIP)
    const maxAttemptsPerDay = currentMaxAttempts()
    if (insideCooldown(now)) {
      noteSkip(now, "cooldown")
      return false
    }
    const day = schedulerDay(now)
    const backoff = backoffBlocked(day)
    const attemptsOf = (id: string) => deps.readAttempts(id, day)
    const items = deps.listFocus()
    const next = pickNext(items, deps.resolveRef, attemptsOf, maxAttemptsPerDay, backoff)
    if (next === undefined) {
      idle(items, attemptsOf, maxAttemptsPerDay, backoff)
      return false
    }
    if (deps.budget().paused) {
      noteSkip(now, "overBudget")
      noteBudget(true)
      return false
    }
    noteBudget(false)
    const used = deps.readAttempts(next.id, day)
    if (used >= maxAttemptsPerDay) {
      noteSkip(now, "other")
      return false
    }
    const refs = (next.blockedBy ?? []).map((ref) => deps.resolveRef(ref))
    const text = schedulerMessage(next, unlockedBy(items, next.id), schedulerReasons(refs))
    let recorded = false
    let outcome: boolean | undefined
    const giveBack = (): void => {
      if (!recorded) return
      recorded = false
      try {
        deps.writeAttempts(next.id, day, used)
      } catch (error) {
        deps.log(`scheduler could not give back the attempt for ${next.id}: ${errorMessage(error)}`)
      }
      deps.log(`scheduler attempt for ${next.id} given back after a failed turn`)
    }
    const settle = (ok: boolean): void => {
      if (outcome !== undefined) return
      outcome = ok
      noteFailure(next.id, day, ok)
      if (!ok) giveBack()
    }
    if (!deps.start(text, settle)) {
      noteSkip(now, "other")
      deps.log(`scheduler could not start a turn for ${next.id} — another turn is already running`)
      return false
    }
    dispatched += 1
    lastDispatchAt = now
    const cap = Number.isFinite(maxAttemptsPerDay) ? String(maxAttemptsPerDay) : "∞"
    deps.log(`scheduler dispatched ${next.id} from ${source} (attempt ${used + 1}/${cap})`)
    try {
      deps.writeAttempts(next.id, day, used + 1)
      recorded = true
      if (outcome === false) giveBack()
      else noteQuota(next.id, used + 1, maxAttemptsPerDay)
    } catch (error) {
      deps.log(`scheduler could not record the attempt for ${next.id}: ${errorMessage(error)}`)
    }
    return true
  }

  function pumpOnce(now: number, source: SchedulerTickSource): boolean {
    if (deps.slots === undefined) return false
    try {
      const plan = planPump(now)
      if (plan.items === undefined) {
        notePump(now, plan.reason, plan.ready, plan.pumpable)
        return false
      }
      return startPump(now, source, plan.items, plan.slots, plan.day, plan.ready)
    } catch (error) {
      deps.log(`scheduler pump failed: ${errorMessage(error)}`)
      return false
    }
  }

  function planPump(
    now: number,
  ):
    | { items: FocusItem[]; slots: SchedulerSlots; day: string; ready: number }
    | { items?: undefined; reason: SchedulerPumpReason; ready: number; pumpable: number } {
    const items = deps.listFocus()
    const ready = schedulerReadiness(items, deps.resolveRef).ready
    if (ready.length === 0) return { reason: "no-ready", ready: 0, pumpable: 0 }
    expireStaleClaim(now)
    if (pumping) return { reason: "already-pumping", ready: ready.length, pumpable: 0 }
    if (deps.turnRunning()) return { reason: "turn-running", ready: ready.length, pumpable: 0 }
    if (insideCooldown(now)) return { reason: "cooldown", ready: ready.length, pumpable: 0 }
    const budget = deps.budget()
    const pumpBudget = currentPumpBudget()
    if (budget.paused) return { reason: "budget-stop", ready: ready.length, pumpable: 0 }
    if (pumpBudget > 0 && budget.todayBillableTokens >= pumpBudget) {
      return { reason: "budget-stop", ready: ready.length, pumpable: 0 }
    }
    const day = schedulerDay(now)
    if (!wakeAllowed(day)) return { reason: "wake-cap", ready: ready.length, pumpable: 0 }
    const maxAttempts = currentMaxAttempts()
    const limitFailures = currentBackoff()
    const ranked = rankReady(items, deps.resolveRef, (id) => deps.readAttempts(id, day))
    const free: FocusItem[] = []
    let inFlight = 0
    let exhausted = 0
    let backedOff = 0
    for (const candidate of ranked) {
      const id = candidate.item.id
      if (claimed.has(id)) inFlight += 1
      else if (candidate.attempts >= maxAttempts) exhausted += 1
      else if (limitFailures > 0 && failuresFor(id, day) >= limitFailures) backedOff += 1
      else free.push(candidate.item)
    }
    const slots = deps.slots?.()
    if (slots === undefined || slots.max <= 0 || slots.running >= slots.max) {
      return { reason: "no-slot", ready: ready.length, pumpable: free.length }
    }
    if (free.length === 0) {
      const reason: SchedulerPumpReason =
        inFlight > 0 ? "already-pumping" : exhausted > 0 ? "all-exhausted" : "backed-off"
      return { reason, ready: ready.length, pumpable: 0 }
    }
    return { items: free.slice(0, SCHEDULER_PUMP_ITEMS_MAX), slots, day, ready: ready.length }
  }

  function startPump(
    now: number,
    source: SchedulerTickSource,
    chosen: FocusItem[],
    slots: SchedulerSlots,
    day: string,
    ready: number,
  ): boolean {
    const maxAttempts = currentMaxAttempts()
    const rows = chosen.map((item) => ({
      id: item.id,
      used: deps.readAttempts(item.id, day),
      failed: failuresFor(item.id, day),
    }))
    const text = schedulerPumpMessage(chosen, slots)
    for (const row of rows) claimed.add(row.id)
    pumping = true
    pumpStartedAt = now
    let recorded = false
    let outcome: boolean | undefined
    const rest = (ok: boolean): void => {
      for (const row of rows) {
        try {
          if (!ok && recorded) deps.writeAttempts(row.id, day, row.used)
        } catch (error) {
          deps.log(`scheduler could not give back the attempt for ${row.id}: ${errorMessage(error)}`)
        }
        noteFailure(row.id, day, ok)
      }
      if (!ok && recorded) deps.log("scheduler pump attempts given back after a failed turn")
      recorded = false
    }
    const settle = (ok: boolean): void => {
      if (outcome !== undefined) return
      outcome = ok
      pumping = false
      pumpStartedAt = null
      for (const row of rows) claimed.delete(row.id)
      rest(ok)
    }
    let started = false
    try {
      started = deps.start(text, settle)
    } catch (error) {
      deps.log(`scheduler pump could not start a turn: ${errorMessage(error)}`)
      started = false
    }
    if (!started) {
      pumping = false
      pumpStartedAt = null
      for (const row of rows) claimed.delete(row.id)
      notePump(now, "turn-running", ready, 0)
      return false
    }
    try {
      for (const row of rows) {
        deps.writeAttempts(row.id, day, row.used + 1)
        noteQuota(row.id, row.used + 1, maxAttempts)
      }
      recorded = true
      if (outcome === false) rest(false)
    } catch (error) {
      deps.log(`scheduler pump could not record the attempts: ${errorMessage(error)}`)
    }
    pumped += 1
    noteWake(day)
    lastPumpAt = now
    lastDispatchAt = now
    dispatched += 1
    pumpReason = null
    pumpReasonAt = now
    pumpReady = ready
    pumpable = rows.length
    const cap = Number.isFinite(maxAttempts) ? String(maxAttempts) : "∞"
    const ids = rows.map((row) => row.id).join(", ")
    deps.log(
      `scheduler pump woke the agent from ${source} with ${rows.length} ready focus (slot ${slots.running}/${slots.max}, attempt ${rows[0].used + 1}/${cap}) — ${ids}`,
    )
    return true
  }

  function notePump(now: number, reason: SchedulerPumpReason, ready: number, free: number): void {
    pumpReason = reason
    pumpReasonAt = now
    pumpReady = Math.max(0, Math.trunc(ready))
    pumpable = Math.max(0, Math.trunc(free))
    try {
      const slots = deps.slots?.()
      const slotText = slots === undefined ? "slot unknown" : `slot ${slots.running}/${slots.max}`
      deps.log(`scheduler pump skipped: ${reason} (${pumpReady} ready, ${pumpable} pumpable, ${slotText})`)
    } catch (error) {
      deps.log(`scheduler pump could not read the slots: ${errorMessage(error)}`)
    }
  }

  function insideCooldown(now: number): boolean {
    const cooldownMs = currentCooldownMs()
    return lastDispatchAt !== null && now - lastDispatchAt < cooldownMs
  }

  function expireStaleClaim(now: number): void {
    if (!pumping || pumpStartedAt === null || now - pumpStartedAt < SCHEDULER_PUMP_CLAIM_MS) return
    const ids = [...claimed].sort().join(", ")
    pumping = false
    pumpStartedAt = null
    claimed.clear()
    deps.log(`scheduler pump claim expired after ${SCHEDULER_PUMP_CLAIM_MS}ms — ${ids} released unsettled`)
  }

  function wakeAllowed(day: string): boolean {
    const cap = currentWakesPerDay()
    if (cap <= 0) return true
    if (pumpDay !== day) return true
    return pumpWakes < cap
  }

  function noteWake(day: string): void {
    if (pumpDay !== day) {
      pumpDay = day
      pumpWakes = 0
    }
    pumpWakes += 1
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

  function backoffBlocked(day: string): ((id: string) => boolean) | undefined {
    const limitFailures = currentBackoff()
    if (deps.readFailures === undefined || limitFailures <= 0) return undefined
    return (id) => failuresFor(id, day) >= limitFailures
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

  function heldReason(): SchedulerHeldReason | undefined {
    if (deps.turnRunning()) return "turnRunning"
    if (deps.jobRunning()) return "jobRunning"
    return undefined
  }

  function noteHeld(now: number, reason: SchedulerHeldReason, source: SchedulerTickSource): void {
    noteSkip(now, reason)
    const changed = logStateChange(logGate, SCHEDULER_LOG_SKIP, reason)
    const overdue = lastSkipLogAt === null || now - lastSkipLogAt >= SCHEDULER_SKIP_LOG_MS
    if (!changed && !overdue) return
    lastSkipLogAt = now
    deps.log(schedulerSkipLine(reason, source))
  }

  function noteBudget(paused: boolean): void {
    if (!logStateChange(logGate, SCHEDULER_LOG_BUDGET, paused ? "paused" : "open")) return
    deps.log(paused ? SCHEDULER_PAUSE_LINE : SCHEDULER_RESUME_LINE)
  }

  function idle(
    items: FocusItem[],
    attemptsOf: (id: string) => number,
    maxAttemptsPerDay: number,
    blocked?: (id: string) => boolean,
  ): void {
    const readiness = schedulerReadiness(items, deps.resolveRef)
    const counts = new Map<string, number>()
    for (const item of readiness.waiting) {
      for (const ref of (item.blockedBy ?? []).map((entry) => deps.resolveRef(entry))) {
        if (ref.met) continue
        counts.set(ref.kind, (counts.get(ref.kind) ?? 0) + 1)
      }
    }
    const dispatchable = dispatchableToday(readiness.ready, attemptsOf, maxAttemptsPerDay, blocked)
    const line = schedulerIdleLine(
      readiness.ready.length,
      readiness.waiting.length,
      topKind(counts),
      dispatchable,
    )
    if (!logStateChange(logGate, SCHEDULER_LOG_IDLE, line)) return
    deps.log(line)
  }

  const tickMs = Math.max(0, Math.trunc(number(opts.tickMs, DEFAULT_SCHEDULER_TICK_MS)))
  let ticker: ReturnType<typeof setInterval> | undefined
  if (tickMs > 0) {
    ticker = setInterval(() => {
      tick()
    }, tickMs)
    ticker.unref?.()
  }

  return {
    notify(source) {
      if (stopped) return
      if (!pending) pendingSource = source
      notified += 1
      pending = true
      if (timer !== undefined) return
      timer = setTimeout(fire, currentDebounceMs())
      timer.unref?.()
    },
    tick,
    stop() {
      stopped = true
      pending = false
      if (ticker !== undefined) {
        clearInterval(ticker)
        ticker = undefined
      }
      if (timer === undefined) return
      clearTimeout(timer)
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
        suppressed: logGate.suppressed,
        lastSkipReason,
        lastSkipAt,
        lastTickAt,
        pump: {
          enabled: deps.slots !== undefined,
          ready: pumpReady,
          pumpable,
          pumped,
          claimed: [...claimed].sort(),
          lastPumpAt,
          lastReason: pumpReason,
          lastReasonAt: pumpReasonAt,
          tokenBudget: currentPumpBudget(),
          backoffFailures: currentBackoff(),
          wakesToday: pumpDay === schedulerDay(currentMs()) ? pumpWakes : 0,
          wakeCap: currentWakesPerDay(),
        },
      }
    },
  }
}

function isReady(item: FocusItem, resolve: (ref: BlockedRef) => ResolvedRef): boolean {
  const refs = (item.blockedBy ?? []).map((ref) => resolve(ref))
  return evaluateBlocked(item, refs).ready
}

function idleCount(value: number): number {
  return Math.max(0, Math.trunc(value))
}

const SCHEDULER_LOG_SKIP = "skip"
const SCHEDULER_LOG_IDLE = "idle"
const SCHEDULER_LOG_BUDGET = "budget"

interface SchedulerLogGate {
  states: Map<string, string>
  suppressed: number
}

function logStateChange(gate: SchedulerLogGate, key: string, state: string): boolean {
  if (gate.states.get(key) === state) {
    gate.suppressed += 1
    return false
  }
  gate.states.set(key, state)
  return true
}

function topKind(counts: Map<string, number>): { kind: string; count: number } | undefined {
  let best: { kind: string; count: number } | undefined
  for (const kind of [...counts.keys()].sort()) {
    const count = counts.get(kind) ?? 0
    if (best === undefined || count > best.count) best = { kind, count }
  }
  return best
}

function refPhrase(ref: ResolvedRef): string {
  if (ref.kind === "job") return `job ${ref.id} exited`
  if (ref.kind === "proposal") return `proposal ${ref.id} applied`
  if (ref.kind === "focus") return `focus ${ref.id} done`
  if (ref.kind === "signal") return `signal ${ref.id} due`
  return `user ${ref.id}`
}

function isTerminal(state: FocusItem["state"]): boolean {
  return state === "done" || state === "dropped" || state === "review"
}

function oneLine(text: string): string {
  return text.replace(/\s+/gu, " ").trim()
}

function optionValue(value: number | (() => number) | undefined, fallback: number): number {
  return number(typeof value === "function" ? value() : value, fallback)
}

function number(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
