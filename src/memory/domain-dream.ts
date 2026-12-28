import { oneLine } from "../shared/strings.ts"
import type { RejectedCompactionOp } from "./compaction-run-state.ts"
import { asInteger } from "./values.ts"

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

type CompactionRoundStop = "batch-empty" | "round-cap" | "budget"

interface CompactionRoundGateInput {
  pending: number
  rounds: number
  roundCap: number
  tokensIn: number
  tokensOut: number
  tokenBudget: number
}

export const COMPACTION_DEFAULT_BATCH = 20

export const COMPACTION_MAX_BATCH = 100

export function compactionCount(
  value: unknown,
  fallback: number,
  min: number,
  max: number = Number.MAX_SAFE_INTEGER,
): number {
  const parsed = asInteger(value)
  if (parsed === undefined) return fallback
  return Math.max(min, Math.min(parsed, max))
}

export function compactionSelectCap(limit: unknown): number {
  return compactionCount(limit, COMPACTION_DEFAULT_BATCH, 1, COMPACTION_MAX_BATCH)
}

export function nextRoundStop(input: CompactionRoundGateInput): CompactionRoundStop | undefined {
  if (input.pending === 0) return "batch-empty"
  if (input.rounds >= input.roundCap) return "round-cap"
  if (input.tokensIn + input.tokensOut >= input.tokenBudget) return "budget"
  return undefined
}

interface CompactionRoundProgressInput {
  acceptedBefore: number
  acceptedAfter: number
  pendingBefore: number
  pendingAfter: number
}

interface CompactionRoundProgress {
  digested: number
  noProgress: boolean
}

export function roundProgress(input: CompactionRoundProgressInput): CompactionRoundProgress {
  return {
    digested: Math.max(0, input.pendingBefore - input.pendingAfter),
    noProgress: input.acceptedAfter === input.acceptedBefore && input.pendingAfter >= input.pendingBefore,
  }
}

interface CompactionRowLike {
  id: string
  kind: string
  importance: number
  text: string
}

export function compactionRowLine(row: CompactionRowLike, maxChars: number): string {
  const text = oneLine(row.text)
  const points = Array.from(text)
  const clipped = points.length > maxChars ? `${points.slice(0, maxChars).join("")}…` : text
  return `[${row.id} ${row.kind} imp ${row.importance.toFixed(2)}] ${clipped}`
}

interface CompactionRoundInput {
  round: number
  pending: number
  budgetLine: string
  hint?: string
  previewLimit: number
  rows: readonly string[]
  createdIds: readonly string[]
  feedback: readonly RejectedCompactionOp[]
  omitted: number
}

export function renderCompactionRoundInput(input: CompactionRoundInput): string {
  const lines = [
    `round ${input.round}: ${input.pending} unprocessed raw memories are left in this batch.`,
    ...(input.hint === undefined || input.hint === "" ? [] : [input.hint]),
    input.budgetLine,
    `unprocessed raw (${input.previewLimit} at most):`,
  ]
  if (input.rows.length === 0) lines.push("(none)")
  lines.push(...input.rows)
  if (input.pending > input.rows.length) {
    lines.push(`…(${input.pending - input.rows.length} more, read them with recall)`)
  }
  if (input.createdIds.length > 0) lines.push(`created this run: ${input.createdIds.join(", ")}`)
  if (input.feedback.length > 0) {
    lines.push("", "rejected last round — fix the reason and try again:")
    for (const entry of input.feedback) lines.push(`- ${entry.op} [${entry.ids.join(", ")}]: ${entry.reason}`)
    if (input.omitted > 0) {
      lines.push(`- …and ${input.omitted} more rejection${input.omitted === 1 ? "" : "s"} withheld to keep this prompt small`)
    }
  }
  return lines.join("\n")
}
