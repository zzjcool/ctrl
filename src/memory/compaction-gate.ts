export const COMPACTION_STALE_RUN_MS = 3 * 60 * 60_000

export const COMPACTION_COOLDOWN_MS = 15 * 60_000

type CompactionTrigger = "auto" | "manual"

export type CompactionGateReason =
  | "idle"
  | "stale"
  | "no-raw"
  | "all-pending"
  | "auto-off"
  | "backoff"
  | "cooldown"
  | "waiting"

interface CompactionDueInput {
  rawCount: number
  parkedCount?: number
  lastEventAt?: Date | null
  lastDispatchAt?: Date | null
  lastRunAt?: Date | null
  now: Date
  idleMinutes: number
  retryAfter?: Date | null
  trigger?: CompactionTrigger
  cooldownMs?: number
}

interface CompactionDueResult {
  due: boolean
  reason: CompactionGateReason
  retryAt?: string
}

export function compactionStaleWaitMs(idleMinutes: number): number {
  const idleMs = Number.isFinite(idleMinutes) && idleMinutes > 0 ? idleMinutes * 60_000 : 0
  return Math.max(COMPACTION_STALE_RUN_MS, idleMs * 2)
}

function millisOf(at: Date | null | undefined): number | undefined {
  if (at === null || at === undefined) return undefined
  const millis = at.getTime()
  return Number.isFinite(millis) ? millis : undefined
}

export function compactionDue(input: CompactionDueInput): CompactionDueResult {
  const parked = input.parkedCount ?? 0
  if (!(input.rawCount > 0)) return { due: false, reason: parked > 0 ? "all-pending" : "no-raw" }
  const automatic = (input.trigger ?? "auto") === "auto"
  if (automatic && !(input.idleMinutes > 0)) return { due: false, reason: "auto-off" }
  const now = input.now.getTime()
  const retryAt = millisOf(input.retryAfter)
  if (retryAt !== undefined && now < retryAt) {
    return { due: false, reason: "backoff", retryAt: new Date(retryAt).toISOString() }
  }
  const lastDispatchAt = millisOf(input.lastDispatchAt)
  const cooldownUntil = automatic ? cooldownEnd(input) : undefined
  if (cooldownUntil !== undefined && now < cooldownUntil) {
    return { due: false, reason: "cooldown", retryAt: new Date(cooldownUntil).toISOString() }
  }
  const lastEventAt = millisOf(input.lastEventAt)
  if (lastEventAt !== undefined && now - lastEventAt >= input.idleMinutes * 60_000) return { due: true, reason: "idle" }
  if (lastDispatchAt !== undefined && now - lastDispatchAt >= compactionStaleWaitMs(input.idleMinutes)) {
    return { due: true, reason: "stale" }
  }
  return { due: false, reason: "waiting" }
}

function cooldownEnd(input: CompactionDueInput): number | undefined {
  const lastRun = millisOf(input.lastRunAt)
  if (lastRun === undefined) return undefined
  const cooldownMs = input.cooldownMs ?? COMPACTION_COOLDOWN_MS
  return lastRun + (Number.isFinite(cooldownMs) && cooldownMs > 0 ? cooldownMs : 0)
}

export function compactionGateNote(result: CompactionDueResult): string {
  switch (result.reason) {
    case "no-raw":
      return "no raw memory is waiting, so the library already holds nothing to compact"
    case "all-pending":
      return "every raw memory is waiting on a human proposal decision, so there is nothing compaction may touch"
    case "auto-off":
      return "automatic compaction is off (dreamIdleMinutes = 0); send a manual request or force a run"
    case "backoff":
      return `the last attempts failed, so the next automatic try waits until ${result.retryAt ?? "later"}; force runs it now`
    case "cooldown":
      return `a compaction run just finished, so the next automatic try waits until ${result.retryAt ?? "later"}; force runs it now`
    case "idle":
      return "the agent has been idle past its window"
    case "stale":
      return "the raw backlog is older than the stale window, so the idle gate is skipped"
    default:
      return "the agent is still active and the backlog is young; force runs it now"
  }
}
