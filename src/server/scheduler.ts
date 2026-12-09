import { EVIDENCE_TASK_LINE } from "../jobs/evidence.ts"
import { delegateWorkKind } from "../jobs/write-guard.ts"
import {
  evaluateBlocked,
  hasAppliedEvidence,
  isAgentOwnedFocusState,
  isPumpableFocusState,
  isSchedulableFocusState,
  isSettledFocusState,
  isTerminalFocusState,
} from "../memory/focus.ts"
import type { BlockedRef, FocusEvidence, FocusItem, ResolvedRef } from "../memory/focus.ts"
import { focusPlanLines } from "../memory/focus-progress.ts"
import {
  DEFAULT_SCHEDULER_COOLDOWN_MS,
  DEFAULT_SCHEDULER_DEBOUNCE_MS,
  DEFAULT_SCHEDULER_MAX_ATTEMPTS_PER_DAY,
  DEFAULT_SCHEDULER_TICK_MS,
  DEFAULT_SCHEDULER_TOKEN_BUDGET,
} from "../settings/defaults.ts"
import { createFocusResumer, type SchedulerResumeDeps } from "./focus-resume.ts"
import { errorMessage, oneLine } from "../shared/strings.ts"

export {
  DEFAULT_SCHEDULER_COOLDOWN_MS,
  DEFAULT_SCHEDULER_DEBOUNCE_MS,
  DEFAULT_SCHEDULER_MAX_ATTEMPTS_PER_DAY,
  DEFAULT_SCHEDULER_TICK_MS,
  DEFAULT_SCHEDULER_TOKEN_BUDGET,
} from "../settings/defaults.ts"

export type { BlockedRef, FocusEvidence, FocusItem, ResolvedRef } from "../memory/focus.ts"

export const SCHEDULER_PREFIX = "[ctrl] 下一步："

export const SCHEDULER_ATTEMPT_PREFIX = "sched"

export const DEFAULT_SCHEDULER_PUMP_BACKOFF_FAILURES = 2

export const SCHEDULER_PUMP_PREFIX = "[ctrl] 槽位空了："

export const SCHEDULER_TIDY_PREFIX = "[ctrl] 没有可派出的 focus："

export const FOCUS_OUTCOME_MARKER = "FOCUS_OUTCOME"

export const SCHEDULER_WORKER_PREFIX = "自动派单：focus"

export const SCHEDULER_DISPATCH_PREFIX = "schedwork"

export const SCHEDULER_FAILURE_PREFIX = "schedfail"

export const DEFAULT_SCHEDULER_PUMP_WAKES_PER_DAY = 12

export const SCHEDULER_PUMP_CLAIM_MS = 1_800_000

export const SCHEDULER_SKIP_LOG_MS = 600_000

export const SCHEDULER_SKIP_LINE = "scheduler skipped: turn or job running"

export const SCHEDULER_SKIP_JOB_LINE = "scheduler skipped: job running"

export const SCHEDULER_TICK_SOURCES = ["turn", "job", "focus", "proposal", "ticker"] as const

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

export type SchedulerDispatchPath = "delegate" | "self-edit"

export type SchedulerDispatch = (
  focusId: string,
  task: string,
  path?: SchedulerDispatchPath,
) => string | undefined | Promise<string | undefined>

export interface SchedulerDeps {
  now?: () => number
  listFocus: () => FocusItem[]
  resolveRef: (ref: BlockedRef) => ResolvedRef
  turnRunning: () => boolean
  jobRunning: () => boolean
  budget: () => SchedulerBudgetState
  start: (text: string, settled: (ok: boolean) => void) => boolean
  dispatch?: SchedulerDispatch
  resume?: SchedulerResumeDeps
  selfEditBusy?: () => boolean
  jobAlive?: (jobId: string) => boolean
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
  | "agent-in-progress"
  | "turn-running"
  | "already-pumping"
  | "cooldown"
  | "wake-cap"
  | "no-slot"
  | "no-worker"
  | "dispatch-failed"
  | "all-exhausted"
  | "backed-off"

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
  dispatchability(): Map<string, FocusDispatchability>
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

export function schedulerDispatchKey(focusId: string, day: string): string {
  return `${SCHEDULER_DISPATCH_PREFIX}:${focusId}:${day}`
}

export function schedulerExhaustedNote(text: string): boolean {
  return /^今日自动调度 \d+ 次未完成，明天自动重试$/u.test(text.trim())
}

export function focusOutcomeTaskLines(): string[] {
  return [
    "",
    "收尾（必须做）：核实完这条 focus 的实际状态后，原样打一行结论，ctrl 读这一行自己推进 focus 状态：",
    `${FOCUS_OUTCOME_MARKER}: done — 一句话证据 + 已在 main 上的 commit sha（改了哪些文件、跑了什么命令、输出是什么）`,
    `${FOCUS_OUTCOME_MARKER}: partial — 还差什么`,
    `${FOCUS_OUTCOME_MARKER}: dropped — 为什么做不了`,
    "★ 报 done 必须给一个 main 上的 commit sha（例：HEAD baa0ef1）；没有 sha 的 done 会被记成 unverified，focus 不会关。",
    "★ 不要只报告不改结论：没有这一行，这条 focus 会被再次派发，造成重复劳动。",
  ]
}

export function schedulerWorkerTask(item: FocusItem, unlocked: FocusItem[] = [], parent?: FocusItem): string {
  const lines = [`${SCHEDULER_WORKER_PREFIX} ${item.id}`, "", `任务：${item.text.trim()}`, ...focusPlanLines(item)]
  const goal = parent === undefined ? "" : oneLine(parent.text)
  if (goal !== "") lines.push(`所属目标：${goal}`)
  const why = item.why === undefined ? "" : item.why.trim()
  if (why !== "") lines.push(`为什么现在做：${why}`)
  const accept = item.accept === undefined ? "" : item.accept.trim()
  if (accept !== "") lines.push(`验收标准：${accept}`)
  const evidence = (item.evidence ?? []).map(evidenceText).filter((entry) => entry !== "")
  if (evidence.length > 0) lines.push(`已有证据：${evidence.join("；")}`)
  const unlocks = unlocked
    .slice(0, SCHEDULER_UNLOCK_LINES)
    .map((entry) => oneLine(entry.text))
    .filter((entry) => entry !== "")
  if (unlocks.length > 0) lines.push(`做完能解锁：${unlocks.join("、")}`)
  lines.push(
    "",
    "动手前先核实这件事是不是已经做完了：",
    "- 先读仓库、数据库和日志的现状，确认这条任务描述仍然成立——它可能已经过时；",
    "- 如果已经做完，直接报告「已完成」并给出证据（改了哪些文件、跑了什么命令、输出是什么），不要为了显得有产出而重做或加码；",
    `- 如果还没做完，按验收标准做完，再把验证命令和完整输出贴出来；\n- ${EVIDENCE_TASK_LINE}`,
    "- 该推进的直接推进；遇到只有用户能定的岔路，停下来把岔路和你的建议写进输出，等用户回来定，别继续猜；做不到的部分明确写出卡在哪里。",
  )
  lines.push(...focusOutcomeTaskLines())
  return lines.join("\n")
}

export function schedulerDispatchPath(item: FocusItem): SchedulerDispatchPath {
  if (item.dispatchKind !== undefined) return item.dispatchKind === "self-edit" ? "self-edit" : "delegate"
  return delegateWorkKind(item.text) === "code" ? "self-edit" : "delegate"
}

export function schedulerPumpMessage(
  item: FocusItem,
  slots: SchedulerSlots,
  unlocked: FocusItem[] = [],
  parent?: FocusItem,
): string {
  const free = Math.max(0, Math.trunc(slots.max) - Math.trunc(slots.running))
  const head = `${SCHEDULER_PUMP_PREFIX}空闲 worker 槽位 ${free}/${Math.max(0, Math.trunc(slots.max))}，worker 起不来，这一条由你自己推进。`
  return [head, "", schedulerWorkerTask(item, unlocked, parent)].join("\n")
}

export function schedulerTidyMessage(reason: SchedulerPumpReason, ready: number): string {
  const head = `${SCHEDULER_TIDY_PREFIX}${reason}（${idleCount(ready)} 条 ready），这一轮的 focus 都派不出去。`
  return [
    head,
    "",
    "自动派单要么今天把这批 focus 的次数用完了，要么它们连续失败正在退避；再等下去 focus 也不会自己动。",
    "这一轮请你整理 focus 面板，让下一轮有东西可派：",
    "- 确实已经做完的，用 focus_set 把 state 设为 done，并把核实到的证据写进 evidence；",
    "- 还差一点的，用 focus_set 写清楚差什么，state 保持 open；",
    "- 做不了的，用 focus_set 设成 dropped 并写 reason；",
    "- 确实还有活要干，就用 focus_set 补一条能直接上手的 open 项。",
    "该自己定的直接定，遇到只有用户能定的岔路就用 ask_user 挂起来等用户判断；处理完就结束这一轮。",
  ].join("\n")
}

function evidenceText(entry: FocusEvidence): string {
  if (typeof entry === "string") return entry.trim()
  return `${entry.kind} ${entry.id}`
}

export function schedulableState(state: FocusItem["state"]): boolean {
  return isSchedulableFocusState(state)
}

export function agentOwnedState(state: FocusItem["state"]): boolean {
  return isAgentOwnedFocusState(state)
}

export function pumpableState(state: FocusItem["state"]): boolean {
  return isPumpableFocusState(state)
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

function candidateItems(
  items: FocusItem[],
  resolve: (ref: BlockedRef) => ResolvedRef,
  open: (state: FocusItem["state"]) => boolean,
): FocusItem[] {
  const held = goalsHeldByChildren(items)
  return items.filter(
    (item) => open(item.state) && item.kind !== "decision" && !held.has(item.id) && isReady(item, resolve) && !hasAppliedEvidence(item),
  )
}

export function goalsHeldByChildren(items: FocusItem[]): Set<string> {
  const children = new Map<string, FocusItem[]>()
  for (const item of items) {
    const parent = item.parent
    if (parent === undefined) continue
    const bucket = children.get(parent)
    if (bucket === undefined) children.set(parent, [item])
    else bucket.push(item)
  }
  const held = new Set<string>()
  for (const item of items) {
    if (item.kind !== "goal") continue
    const kids = children.get(item.id)
    if (kids === undefined || kids.length === 0) continue
    if (kids.some((kid) => !isSettledFocusState(kid.state))) held.add(item.id)
  }
  return held
}

export function parentOf(items: FocusItem[], item: FocusItem): FocusItem | undefined {
  const parent = item.parent
  if (parent === undefined) return undefined
  return items.find((entry) => entry.id === parent)
}

export function earliestSignalDue(items: FocusItem[], now: number = Date.now()): number | null {
  let due: number | null = null
  for (const item of items) {
    if (isTerminalFocusState(item.state)) continue
    for (const ref of item.blockedBy ?? []) {
      if (ref.kind !== "signal") continue
      const at = Date.parse(ref.until)
      if (!Number.isFinite(at) || at <= now) continue
      if (due === null || at < due) due = at
    }
  }
  return due
}

export function schedulerReadiness(
  items: FocusItem[],
  resolve: (ref: BlockedRef) => ResolvedRef,
): SchedulerReadiness {
  const ready = candidateItems(items, resolve, schedulableState)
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
  return rankCandidates(candidateItems(items, resolve, schedulableState), items, attemptsOf)
}

function rankCandidates(
  ready: FocusItem[],
  items: FocusItem[],
  attemptsOf: (id: string) => number,
): Array<{ item: FocusItem; unlocks: number; attempts: number }> {
  const candidates = ready.map((item) => ({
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
  const currentBackoff = (): number =>    Math.max(0, Math.trunc(optionValue(opts.pumpBackoff, DEFAULT_SCHEDULER_PUMP_BACKOFF_FAILURES)))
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
  const claims = new Map<string, PumpClaim>()
  let pumping = false
  let awaitingWorker = 0
  let pumpStartedAt: number | null = null
  let pumpDay = ""
  let pumpWakes = 0
  let pumped = 0
  let workersStarted = 0
  let lastPumpAt: number | null = null
  let pumpReason: SchedulerPumpReason | null = null
  let pumpReasonAt: number | null = null
  const wakeFallbacks: Partial<Record<SchedulerPumpReason, number>> = {}
  let pumpReady = 0
  let pumpable = 0
  let tidyWakeAt: number | null = null
  const logGate: SchedulerLogGate = { states: new Map([[SCHEDULER_LOG_BUDGET, "open"]]), suppressed: 0 }
  const countersSince = currentMs()
  const skipped: SchedulerSkipCounts = { turnRunning: 0, jobRunning: 0, overBudget: 0, cooldown: 0, other: 0 }
  const ticksBySource: SchedulerTickCounts = { turn: 0, job: 0, focus: 0, proposal: 0, ticker: 0 }
  let lastSkipReason: SchedulerSkipReason | null = null
  let lastSkipAt: number | null = null
  let lastTickAt: number | null = null
  let wakeTimer: ReturnType<typeof setTimeout> | undefined
  const resumeOnce = createFocusResumer(deps, (at) => {
    dispatched += 1
    lastDispatchAt = at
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
    try {
      const pending = probe()
      if (typeof pending === "object" && pending !== null && "catch" in pending) {
        void (pending as Promise<unknown>).catch((error: unknown) => {
          deps.log(`scheduler could not probe the focus conditions: ${errorMessage(error)}`)
        })
      }
    } catch (error) {
      deps.log(`scheduler could not probe the focus conditions: ${errorMessage(error)}`)
    }
  }

  function armSignalWake(): void {
    if (stopped) return
    if (wakeTimer !== undefined) {
      clearTimeout(wakeTimer)
      wakeTimer = undefined
    }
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
    wakeTimer = setTimeout(() => {
      wakeTimer = undefined
      tick()
    }, delay)
    wakeTimer.unref?.()
  }

  function tick(): boolean {
    if (stopped) return false
    if (deps.paused?.() === true) return false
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
      settleDependencies()
      probeConditions()
      const pumped = pumpOnce(now, source)
      if (pumped !== "none") {
        armSignalWake()
        return true
      }
      const resumed = resumeOnce({ listFocus: deps.listFocus, turnRunning: deps.turnRunning, now, source })
      if (!resumed && awaitingWorker > 0) {
        armSignalWake()
        return false
      }
      const dispatched = resumed || dispatchOnce(now, source)
      armSignalWake()
      return dispatched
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
      logIdle(deps, logGate, items, attemptsOf, maxAttemptsPerDay, backoff)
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

  function pumpOnce(now: number, source: SchedulerTickSource): PumpOutcome {
    if (deps.slots === undefined) return "none"
    try {
      const plan = planPump(now)
      if (plan.item === undefined) {
        const woke = tidyInstead(now, source, plan.reason, plan.ready)
        if (woke !== undefined) return woke
        notePump(now, plan.reason, plan.ready, plan.pumpable)
        return "none"
      }
      return startPump(now, source, plan)
    } catch (error) {
      deps.log(`scheduler pump failed: ${errorMessage(error)}`)
      return "none"
    }
  }

  function planPump(
    now: number,
  ):
    | { item: FocusItem; items: FocusItem[]; slots: SchedulerSlots; day: string; ready: number; free: number }
    | { item?: undefined; reason: SchedulerPumpReason; ready: number; pumpable: number } {
    const items = deps.listFocus()
    releaseClaims(now)
    releaseTidyWake(now)
    const ready = candidateItems(items, deps.resolveRef, pumpableState)
    if (ready.length === 0) {
      const reason: SchedulerPumpReason = items.some((item) => agentOwnedState(item.state))
        ? "agent-in-progress"
        : "no-ready"
      return { reason, ready: 0, pumpable: 0 }
    }
    if (pumping) return { reason: "already-pumping", ready: ready.length, pumpable: 0 }
    if (tidyWakeAt !== null) return { reason: "already-pumping", ready: ready.length, pumpable: 0 }
    if (deps.turnRunning()) return { reason: "turn-running", ready: ready.length, pumpable: 0 }
    if (insideCooldown(now)) return { reason: "cooldown", ready: ready.length, pumpable: 0 }
    const day = schedulerDay(now)
    const maxAttempts = currentMaxAttempts()
    const limitFailures = currentBackoff()
    const ranked = rankCandidates(ready, items, (id) => deps.readAttempts(id, day))
    const selfEditBusy = deps.selfEditBusy?.() === true
    const free: FocusItem[] = []
    let inFlight = 0
    let exhausted = 0
    let backedOff = 0
    for (const candidate of ranked) {
      const id = candidate.item.id
      if (claims.has(id)) inFlight += 1
      else if (candidate.attempts >= maxAttempts) exhausted += 1
      else if (limitFailures > 0 && failuresFor(id, day) >= limitFailures) backedOff += 1
      else if (selfEditBusy && schedulerDispatchPath(candidate.item) === "self-edit") inFlight += 1
      else free.push(candidate.item)
    }
    if (free.length === 0) {
      const reason: SchedulerPumpReason =
        inFlight > 0 ? "already-pumping" : exhausted > 0 ? "all-exhausted" : "backed-off"
      return { reason, ready: ready.length, pumpable: 0 }
    }
    const slots = deps.slots?.() ?? { running: 0, max: 0 }
    return { item: free[0], items, slots, day, ready: ready.length, free: free.length }
  }

  function tidyInstead(
    now: number,
    source: SchedulerTickSource,
    reason: SchedulerPumpReason,
    ready: number,
  ): PumpOutcome | undefined {
    if (reason !== "all-exhausted" && reason !== "backed-off") return undefined
    const day = schedulerDay(now)
    if (!wakeAllowed(day)) {
      notePump(now, "wake-cap", ready, 0)
      return "none"
    }
    tidyWakeAt = now
    const settle = (): void => {
      tidyWakeAt = null
    }
    let started = false
    try {
      started = deps.start(schedulerTidyMessage(reason, ready), settle)
    } catch (error) {
      deps.log(`scheduler pump could not start a tidy turn: ${errorMessage(error)}`)
      started = false
    }
    if (!started) {
      tidyWakeAt = null
      notePump(now, "turn-running", ready, 0)
      return "none"
    }
    pumped += 1
    noteWake(day)
    lastPumpAt = now
    lastDispatchAt = now
    dispatched += 1
    pumpReason = reason
    pumpReasonAt = now
    pumpReady = ready
    pumpable = 0
    deps.log(
      `scheduler pump woke the agent from ${source} to tidy the focus list instead of dispatching a worker: ${reason} (${ready} ready, nothing pumpable)`,
    )
    return "wake"
  }

  function releaseTidyWake(now: number): void {
    if (tidyWakeAt === null) return
    if (now - tidyWakeAt < SCHEDULER_PUMP_CLAIM_MS) return
    tidyWakeAt = null
    deps.log(`scheduler pump tidy wake expired after ${SCHEDULER_PUMP_CLAIM_MS}ms — the fallthrough is open again`)
  }

  function startPump(
    now: number,
    source: SchedulerTickSource,
    plan: { item: FocusItem; items: FocusItem[]; slots: SchedulerSlots; day: string; ready: number; free: number },
  ): PumpOutcome {
    const { item, items, slots, day, ready, free } = plan
    const used = deps.readAttempts(item.id, day)
    const unlocked = unlockedBy(items, item.id)
    pumpable = Math.max(0, Math.trunc(free))
    const blocked = slotBlocker(slots)
    if (blocked === undefined) {
      const task = schedulerWorkerTask(item, unlocked, parentOf(items, item))
      const attempt = tryDispatch(item.id, task, schedulerDispatchPath(item))
      if (typeof attempt === "string") {
        return startWorker(now, source, day, item, attempt, slots, used, ready)
      }
      if (attempt === undefined) {
        return wakeInstead(now, source, day, item, unlocked, slots, used, ready, free, "dispatch-failed")
      }
      return awaitWorker(now, source, day, item, unlocked, slots, used, ready, free, attempt)
    }
    return wakeInstead(now, source, day, item, unlocked, slots, used, ready, free, blocked)
  }

  function tryDispatch(
    focusId: string,
    task: string,
    path: SchedulerDispatchPath,
  ): string | undefined | Promise<string | undefined> {
    const dispatch = deps.dispatch
    if (dispatch === undefined) return undefined
    try {
      const attempt = dispatch(focusId, task, path)
      if (attempt === undefined) return undefined
      if (typeof attempt !== "string") return attempt
      return attempt.trim() === "" ? undefined : attempt
    } catch (error) {
      deps.log(`scheduler pump could not start a worker for ${focusId}: ${errorMessage(error)}`)
      return undefined
    }
  }

  function awaitWorker(
    now: number,
    source: SchedulerTickSource,
    day: string,
    item: FocusItem,
    unlocked: FocusItem[],
    slots: SchedulerSlots,
    used: number,
    ready: number,
    free: number,
    pending: Promise<string | undefined>,
  ): PumpOutcome {
    const claim: PumpClaim = { at: now, pending: true }
    claims.set(item.id, claim)
    pumping = true
    awaitingWorker += 1
    pumpStartedAt = now
    const settle = (jobId: string | undefined): void => {
      const owned = claims.get(item.id) === claim && claim.settled !== true
      settleClaim(claim)
      if (!owned) return
      if (jobId !== undefined) {
        startWorker(currentMs(), source, day, item, jobId, slots, used, ready)
        return
      }
      claims.delete(item.id)
      wakeInstead(currentMs(), source, day, item, unlocked, slots, used, ready, free, "dispatch-failed")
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

  function startWorker(
    now: number,
    source: SchedulerTickSource,
    day: string,
    item: FocusItem,
    jobId: string,
    slots: SchedulerSlots,
    used: number,
    ready: number,
  ): PumpOutcome {
    const maxAttempts = currentMaxAttempts()
    claims.set(item.id, { at: now, jobId })
    pumped += 1
    workersStarted += 1
    lastPumpAt = now
    lastDispatchAt = now
    dispatched += 1
    pumpReason = null
    pumpReasonAt = now
    pumpReady = ready
    try {
      deps.writeAttempts(item.id, day, used + 1)
      noteQuota(item.id, used + 1, maxAttempts)
      noteWorker(item.id, day)
    } catch (error) {
      deps.log(`scheduler pump could not record the attempt for ${item.id}: ${errorMessage(error)}`)
    }
    const cap = Number.isFinite(maxAttempts) ? String(maxAttempts) : "∞"
    deps.log(
      `scheduler pump started worker ${jobId} on ${item.id} from ${source} (slot ${slots.running}/${slots.max}, attempt ${used + 1}/${cap})`,
    )
    return "worker"
  }

  function wakeInstead(
    now: number,
    source: SchedulerTickSource,
    day: string,
    item: FocusItem,
    unlocked: FocusItem[],
    slots: SchedulerSlots,
    used: number,
    ready: number,
    free: number,
    why: SchedulerPumpReason,
  ): PumpOutcome {
    if (!wakeAllowed(day)) {
      notePump(now, "wake-cap", ready, free)
      return "none"
    }
    const maxAttempts = currentMaxAttempts()
    const text = schedulerPumpMessage(item, slots, unlocked, parentOf(deps.listFocus(), item))
    claims.set(item.id, { at: now, wake: true })
    pumping = true
    pumpStartedAt = now
    let recorded = false
    let outcome: boolean | undefined
    const giveBack = (): void => {
      try {
        deps.writeAttempts(item.id, day, used)
      } catch (error) {
        deps.log(`scheduler could not give back the attempt for ${item.id}: ${errorMessage(error)}`)
      }
      deps.log("scheduler pump attempt given back after a failed turn")
    }
    const settle = (ok: boolean): void => {
      if (outcome !== undefined) return
      outcome = ok
      pumping = false
      pumpStartedAt = null
      claims.delete(item.id)
      noteFailure(item.id, day, ok)
      if (!ok && recorded) {
        recorded = false
        giveBack()
      }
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
      claims.delete(item.id)
      notePump(now, "turn-running", ready, 0)
      return "none"
    }
    try {
      deps.writeAttempts(item.id, day, used + 1)
      noteQuota(item.id, used + 1, maxAttempts)
      recorded = true
      if (outcome === false) settle(false)
    } catch (error) {
      deps.log(`scheduler pump could not record the attempt: ${errorMessage(error)}`)
    }
    pumped += 1
    noteWake(day)
    lastPumpAt = now
    lastDispatchAt = now
    dispatched += 1
    wakeFallbacks[why] = (wakeFallbacks[why] ?? 0) + 1
    pumpReason = why
    pumpReasonAt = now
    pumpReady = ready
    const cap = Number.isFinite(maxAttempts) ? String(maxAttempts) : "∞"
    deps.log(
      `scheduler pump woke the agent from ${source} instead of dispatching ${item.id}: ${why} (slot ${slots.running}/${slots.max}, attempt ${used + 1}/${cap})`,
    )
    return "wake"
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

  function settleClaim(claim: PumpClaim): boolean {
    if (claim.settled === true) return false
    claim.settled = true
    if (claim.pending === true) awaitingWorker = Math.max(0, awaitingWorker - 1)
    if (claim.wake === true || claim.pending === true) {
      pumping = false
      pumpStartedAt = null
    }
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
    const probe = deps.jobAlive
    if (probe === undefined) return true
    try {
      return probe(jobId)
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
    } catch (error) {      deps.log(`scheduler could not record the failure count for ${focusId}: ${errorMessage(error)}`)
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
      if (wakeTimer !== undefined) {
        clearTimeout(wakeTimer)
        wakeTimer = undefined
      }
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
          claimed: [...claims.keys()].sort(),
          lastPumpAt,
          lastReason: pumpReason,
          lastReasonAt: pumpReasonAt,
          wakeFallbacks: { ...wakeFallbacks },
          workersStarted,
          backoffFailures: currentBackoff(),
          wakesToday: pumpDay === schedulerDay(currentMs()) ? pumpWakes : 0,
          wakeCap: currentWakesPerDay(),
        },
      }
    },
    dispatchability() {
      return focusDispatchability()
    },
  }
}

function isReady(item: FocusItem, resolve: (ref: BlockedRef) => ResolvedRef): boolean {
  const refs = (item.blockedBy ?? []).map((ref) => resolve(ref))
  return evaluateBlocked(item, refs).ready
}

function logIdle(
  deps: SchedulerDeps,
  gate: SchedulerLogGate,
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
  const line = schedulerIdleLine(readiness.ready.length, readiness.waiting.length, topKind(counts), dispatchable)
  if (!logStateChange(gate, SCHEDULER_LOG_IDLE, line)) return
  deps.log(line)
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

interface PumpClaim {
  at: number
  jobId?: string
  wake?: boolean
  pending?: boolean
  settled?: boolean
}

type PumpOutcome = "worker" | "wake" | "none"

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
  return isTerminalFocusState(state)
}

function optionValue(value: number | (() => number) | undefined, fallback: number): number {
  return number(typeof value === "function" ? value() : value, fallback)
}

function number(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback
}
