import { formatElapsed } from "../jobs/tools.ts"
import {
  DEFAULT_HEARTBEAT_IDLE_MINUTES,
  DEFAULT_HEARTBEAT_MAX_PER_DAY,
  DEFAULT_HEARTBEAT_SAFETY_MS,
  DEFAULT_HEARTBEAT_TICK_MS,
  DEFAULT_HEARTBEAT_TOKEN_BUDGET,
} from "../settings/defaults.ts"
import type { FocusItem } from "../memory/focus.ts"
import type { FocusNoticeKind } from "../kernel/events/notice.ts"
import { errorMessage, oneLine } from "../shared/strings.ts"

export const HEARTBEAT_COUNTER_PREFIX = "heartbeat"

export const HEARTBEAT_FOCUS_LINES = 5

export {
  DEFAULT_HEARTBEAT_IDLE_MINUTES,
  DEFAULT_HEARTBEAT_MAX_PER_DAY,
  DEFAULT_HEARTBEAT_SAFETY_MS,
  DEFAULT_HEARTBEAT_TICK_MS,
  DEFAULT_HEARTBEAT_TOKEN_BUDGET,
} from "../settings/defaults.ts"

export const PROPOSAL_BLOCKING_MS = 24 * 60 * 60 * 1000

export const HEARTBEAT_DETAIL_MAX = 240

export interface ProposalSummary {
  id: string
  ageMs: number
  diffstat: string
  blocking: boolean
}

export function proposalSummary(
  proposal: { id: string; createdAt: string; diffstat?: string },
  now: number,
): ProposalSummary {
  const createdAt = Date.parse(proposal.createdAt)
  const ageMs = Number.isFinite(createdAt) ? Math.max(0, now - createdAt) : 0
  const diffstat = proposal.diffstat === undefined ? "" : oneLine(proposal.diffstat, 200)
  return {
    id: proposal.id,
    ageMs,
    diffstat: diffstat === "" ? "no diffstat" : diffstat,
    blocking: ageMs > PROPOSAL_BLOCKING_MS,
  }
}

export interface HeartbeatAttention {
  focusId: string
  kind: FocusNoticeKind
  title: string
  summary: string
}

export interface HeartbeatLimits {
  idleMinutes: number
  dailyTokenBudget: number
  maxPerDay: number
}

export interface HeartbeatDeps {
  now: () => number
  usageToday: () => { tokens: number }
  openFocus: () => number
  staleFocus?: () => FocusItem[]
  openProposals: () => ProposalSummary[]
  lastEventAt: () => string | undefined
  notify: (items: HeartbeatAttention[]) => void
  readCounter: (date: string) => number
  writeCounter: (date: string, count: number) => void
  schedulerLastDispatchAt?: () => number | null
  limits?: () => HeartbeatLimits
  onDailyCheckup?: (date: string) => void | Promise<void>
  paused?: () => boolean
}

export interface HeartbeatOptions {
  idleMinutes?: number
  dailyTokenBudget?: number
  maxPerDay?: number
  tickMs?: number
  safetyWindowMs?: number
}

export type HeartbeatSkipReason =
  | "quota-blocked"
  | "idle-disabled"
  | "scheduler-recent"
  | "no-event"
  | "idle-below-threshold"
  | "no-work"
  | "over-budget"
  | "over-daily-cap"
  | "start-failed"
  | "error"

export interface HeartbeatStatus {
  blocked: boolean
  lastError: string | null
  lastCheckAt: string | null
  lastDispatchAt: string | null
  lastTickAt: string | null
  lastSettleAt: string | null
  lastSkipReason: HeartbeatSkipReason | null
}

export interface Heartbeat {
  readonly idleMinutes: number
  readonly dailyTokenBudget: number
  readonly maxPerDay: number
  status(): HeartbeatStatus
  tick(): boolean
  stop(): void
}

export const IDLE_HEARTBEAT_STATUS: HeartbeatStatus = {
  blocked: false,
  lastError: null,
  lastCheckAt: null,
  lastDispatchAt: null,
  lastTickAt: null,
  lastSettleAt: null,
  lastSkipReason: null,
}

export function readHeartbeatStatus(heartbeat: Heartbeat | undefined): HeartbeatStatus {
  if (heartbeat === undefined) return { ...IDLE_HEARTBEAT_STATUS }
  try {
    const status = heartbeat.status()
    return {
      blocked: status.blocked === true,
      lastError: status.lastError ?? null,
      lastCheckAt: status.lastCheckAt ?? null,
      lastDispatchAt: status.lastDispatchAt ?? null,
      lastTickAt: status.lastTickAt ?? null,
      lastSettleAt: status.lastSettleAt ?? null,
      lastSkipReason: status.lastSkipReason ?? null,
    }
  } catch (error) {
    return { ...IDLE_HEARTBEAT_STATUS, lastError: errorMessage(error) }
  }
}

export function healthPayload(agent: string, status: HeartbeatStatus): Record<string, unknown> {
  if (!status.blocked) return { status: "ok", agent }
  return { status: "ok", agent, heartbeat: "blocked" }
}

export function heartbeatCounterKey(date: string): string {
  return `${HEARTBEAT_COUNTER_PREFIX}:${date}`
}

export function heartbeatDate(at: number): string {
  const when = new Date(at)
  const month = String(when.getMonth() + 1).padStart(2, "0")
  const day = String(when.getDate()).padStart(2, "0")
  return `${when.getFullYear()}-${month}-${day}`
}

export function heartbeatAttention(input: {
  idleMs: number
  openProposals: ProposalSummary[]
  staleFocus: FocusItem[]
}): HeartbeatAttention[] {
  const idle = formatElapsed(input.idleMs)
  const proposals = input.openProposals.filter((proposal) => proposal.blocking)
  const items: HeartbeatAttention[] = proposals.map((proposal) => ({
    focusId: proposal.id,
    kind: "review",
    title: `proposal ${proposal.id} 等你拍板`,
    summary: `已经开了 ${formatElapsed(proposal.ageMs)}（${proposal.diffstat}）：apply 或写一句理由 discard，别让它一直开着`,
  }))
  for (const item of input.staleFocus) {
    items.push({
      focusId: item.id,
      kind: "blocked_user",
      title: oneLine(item.title ?? item.text, HEARTBEAT_DETAIL_MAX),
      summary: `已经超过 3 天没有新证据（idle ${idle}）：继续并写下一步、合并到别的条目，或者 dropped 并给 reason`,
    })
  }
  return items
}

export function createHeartbeat(deps: HeartbeatDeps, opts: HeartbeatOptions = {}): Heartbeat {
  const idleMinutes = number(opts.idleMinutes, DEFAULT_HEARTBEAT_IDLE_MINUTES)
  const dailyTokenBudget = number(opts.dailyTokenBudget, DEFAULT_HEARTBEAT_TOKEN_BUDGET)
  const maxPerDay = Math.trunc(number(opts.maxPerDay, DEFAULT_HEARTBEAT_MAX_PER_DAY))
  const tickMs = Math.trunc(number(opts.tickMs, DEFAULT_HEARTBEAT_TICK_MS))
  const safetyWindowMs = Math.trunc(number(opts.safetyWindowMs, DEFAULT_HEARTBEAT_SAFETY_MS))
  const currentLimits = (): HeartbeatLimits => deps.limits?.() ?? { idleMinutes, dailyTokenBudget, maxPerDay }
  let timer: ReturnType<typeof setInterval> | undefined
  let stopped = false
  let owed: { date: string; count: number } | undefined
  let lastQuotaError: string | null = null
  let lastCheckAt: number | null = null
  let lastDispatchAt: number | null = null
  let lastSettleAt: number | null = null
  let lastSkipReason: HeartbeatSkipReason | null = null

  const ledgerBlocked = (): boolean => {
    if (owed === undefined) return false
    try {
      return currentLimits().maxPerDay > 0
    } catch {
      return maxPerDay > 0
    }
  }

  const status = (): HeartbeatStatus => ({
    blocked: ledgerBlocked(),
    lastError: lastQuotaError,
    lastCheckAt: isoAt(lastCheckAt),
    lastDispatchAt: isoAt(lastDispatchAt),
    lastTickAt: isoAt(lastDispatchAt),
    lastSettleAt: isoAt(lastSettleAt),
    lastSkipReason,
  })

  const skip = (reason: HeartbeatSkipReason): false => {
    lastSkipReason = reason
    return false
  }

  const quotaFailed = (message: string): false => {
    warn(message)
    lastQuotaError = message
    return false
  }

  const store = (date: string, count: number): boolean => {
    try {
      deps.writeCounter(date, count)
    } catch (error) {
      return quotaFailed(`heartbeat quota write failed: ${errorMessage(error)} (${date} needs ${count})`)
    }
    let stored: number
    try {
      stored = deps.readCounter(date)
    } catch (error) {
      return quotaFailed(`heartbeat quota unverified: ${errorMessage(error)} (${date} needs ${count})`)
    }
    if (stored >= count) {
      lastQuotaError = null
      return true
    }
    return quotaFailed(`heartbeat quota lost: ${date} still reads ${stored} after writing ${count}`)
  }

  const flush = (): boolean => {
    if (owed === undefined) return true
    if (!store(owed.date, owed.count)) return false
    owed = undefined
    return true
  }

  const count = (date: string): void => {
    try {
      const next = deps.readCounter(date) + 1
      if (store(date, next)) {
        lastSettleAt = deps.now()
        return
      }
      if (owed === undefined) owed = { date, count: next }
    } catch (error) {
      quotaFailed(`heartbeat quota not counted: ${errorMessage(error)} (${date})`)
    }
  }

  const tick = (): boolean => {
    if (stopped) return false
    if (deps.paused?.() === true) return false
    runDailyCheckup(deps)
    try {
      lastCheckAt = deps.now()
      const limits = currentLimits()
      if (!flush() && limits.maxPerDay > 0) return skip("quota-blocked")
      if (!(limits.idleMinutes > 0)) return skip("idle-disabled")
      const now = deps.now()
      if (schedulerRanRecently(deps, now, safetyWindowMs)) return skip("scheduler-recent")
      const last = lastEventMs(deps)
      if (last === undefined) return skip("no-event")
      const idleMs = now - last
      if (idleMs < limits.idleMinutes * 60_000) return skip("idle-below-threshold")
      const openFocus = deps.openFocus()
      const proposals = deps.openProposals()
      if (openFocus <= 0 && proposals.length === 0) return skip("no-work")
      if (limits.dailyTokenBudget > 0 && deps.usageToday().tokens >= limits.dailyTokenBudget) return skip("over-budget")
      const date = heartbeatDate(now)
      const used = deps.readCounter(date)
      if (limits.maxPerDay > 0 && used >= limits.maxPerDay) return skip("over-daily-cap")
      const items = heartbeatAttention({
        idleMs,
        openProposals: proposals,
        staleFocus: deps.staleFocus === undefined ? [] : deps.staleFocus(),
      })
      if (items.length === 0) return skip("no-work")
      try {
        deps.notify(items)
      } catch (error) {
        warn(`heartbeat notices did not land: ${errorMessage(error)}`)
        return skip("start-failed")
      }
      count(date)
      lastDispatchAt = deps.now()
      lastSkipReason = null
      return true
    } catch (error) {
      warn(`heartbeat skipped: ${errorMessage(error)}`)
      return skip("error")
    }
  }

  if (tickMs > 0) {
    timer = setInterval(() => {
      tick()
    }, tickMs)
    timer.unref?.()
  }

  return {
    get idleMinutes() {
      return currentLimits().idleMinutes
    },
    get dailyTokenBudget() {
      return currentLimits().dailyTokenBudget
    },
    get maxPerDay() {
      return currentLimits().maxPerDay
    },
    status,
    tick,
    stop() {
      stopped = true
      if (timer === undefined) return
      clearInterval(timer)
      timer = undefined
    },
  }
}

function runDailyCheckup(deps: HeartbeatDeps): void {
  const hook = deps.onDailyCheckup
  if (hook === undefined) return
  try {
    const result = hook(heartbeatDate(deps.now()))
    if (result instanceof Promise) {
      result.catch((error: unknown) => warn(`daily checkup failed: ${errorMessage(error)}`))
    }
  } catch (error) {
    warn(`daily checkup failed: ${errorMessage(error)}`)
  }
}

function schedulerRanRecently(deps: HeartbeatDeps, now: number, safetyWindowMs: number): boolean {
  const read = deps.schedulerLastDispatchAt
  if (read === undefined) return false
  const at = read()
  if (at === null || !Number.isFinite(at)) return false
  return now - at < safetyWindowMs
}

function lastEventMs(deps: HeartbeatDeps): number | undefined {
  const raw = deps.lastEventAt()
  if (raw === undefined) return undefined
  const at = Date.parse(raw)
  return Number.isFinite(at) ? at : undefined
}

function isoAt(at: number | null): string | null {
  return at === null ? null : new Date(at).toISOString()
}

function number(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback
}

function warn(message: string): void {
  process.stderr.write(`ctrl: ${message}\n`)
}
