export const COMPACTION_STALE_RUN_MS = 3 * 60 * 60_000

export type CompactionGateReason = "idle" | "stale" | "no-raw" | "auto-off" | "backoff" | "waiting"

export interface CompactionDueInput {
  rawCount: number
  lastEventAt?: Date | null
  lastDispatchAt?: Date | null
  now: Date
  idleMinutes: number
  retryAfter?: Date | null
}

export interface CompactionDueResult {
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
  if (!(input.rawCount > 0)) return { due: false, reason: "no-raw" }
  if (!(input.idleMinutes > 0)) return { due: false, reason: "auto-off" }
  const now = input.now.getTime()
  const retryAt = millisOf(input.retryAfter)
  if (retryAt !== undefined && now < retryAt) {
    return { due: false, reason: "backoff", retryAt: new Date(retryAt).toISOString() }
  }
  const lastEventAt = millisOf(input.lastEventAt)
  if (lastEventAt !== undefined && now - lastEventAt >= input.idleMinutes * 60_000) return { due: true, reason: "idle" }
  const lastDispatchAt = millisOf(input.lastDispatchAt)
  if (lastDispatchAt !== undefined && now - lastDispatchAt >= compactionStaleWaitMs(input.idleMinutes)) {
    return { due: true, reason: "stale" }
  }
  return { due: false, reason: "waiting" }
}

export function compactionGateNote(result: CompactionDueResult): string {
  switch (result.reason) {
    case "no-raw":
      return "no raw memory is waiting, so the library already holds nothing to compact"
    case "auto-off":
      return "automatic compaction is off (dreamIdleMinutes = 0); run it with force"
    case "backoff":
      return `the last attempts failed, so the next automatic try waits until ${result.retryAt ?? "later"}; force runs it now`
    case "idle":
      return "the agent has been idle past its window"
    case "stale":
      return "the raw backlog is older than the stale window, so the idle gate is skipped"
    default:
      return "the agent is still active and the backlog is young; force runs it now"
  }
}
