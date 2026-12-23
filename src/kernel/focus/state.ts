import { charLimit } from "../limits.ts"
import { FOCUS_DISPATCH_KINDS, FOCUS_KINDS, FOCUS_STATES } from "./types.ts"
import type { FocusDispatchKind, FocusItem, FocusKind, FocusState } from "./types.ts"

export const DEFAULT_FOCUS_STATE: FocusState = "open"

export const FOCUS_ORDER: Record<FocusState, number> = {
  doing: 0,
  open: 1,
  blocked: 2,
  review: 3,
  done: 4,
  dropped: 5,
}

export const MAX_FOCUS_TEXT = 500

export const MAX_FOCUS_TITLE = 120

export const FOCUS_TITLE_LIMIT = charLimit(MAX_FOCUS_TITLE)

export const MAX_FOCUS_TITLE_HARD = FOCUS_TITLE_LIMIT.hard

export const DEFAULT_FOCUS_LIMIT = 50
export const MAX_FOCUS_LIMIT = 999

export const STALE_MS = 3 * 24 * 60 * 60 * 1000

export interface GoalChildProgress {
  total: number
  done: number
  dropped: number
  active: number
}

export type FocusSyncOrigin = "applied" | "closed"

export const FOCUS_SYSTEM_KINDS = [
  "panel-close",
  "lease-reclaim",
  "worker-settle",
  "worker-advance",
  "revision-hold",
  "dispatch-claim",
  "proposal-sync",
  "create-init",
  "internal-migration",
  "question-answer",
  "question-void",
  "orphan-resume",
  "transient-retry",
] as const

export type FocusSystemKind = (typeof FOCUS_SYSTEM_KINDS)[number]

export function isFocusSystemKind(value: unknown): value is FocusSystemKind {
  return typeof value === "string" && (FOCUS_SYSTEM_KINDS as readonly string[]).includes(value)
}

const DONE_WORK_TRAIL_STATES = ["doing", "blocked", "review"] as const

export type FocusRequiredField = "evidence" | "accept" | "why" | "reason"

export const PANEL_FOCUS_ACCEPT = "用户在面板上把它标成完成"

export const FOCUS_REQUIREMENTS: Record<FocusState, FocusRequiredField[]> = {
  open: ["accept"],
  doing: ["evidence"],
  blocked: ["why"],
  review: [],
  done: ["evidence"],
  dropped: ["reason"],
}

export function isFocusState(value: unknown): value is FocusState {
  return typeof value === "string" && (FOCUS_STATES as readonly string[]).includes(value)
}

export function isFocusDispatchKind(value: unknown): value is FocusDispatchKind {
  return typeof value === "string" && (FOCUS_DISPATCH_KINDS as readonly string[]).includes(value)
}

export function isFocusKind(value: unknown): value is FocusKind {
  return typeof value === "string" && (FOCUS_KINDS as readonly string[]).includes(value)
}

export function isThinAirDone(from: FocusState, to: FocusState): boolean {
  return to === "done" && !(DONE_WORK_TRAIL_STATES as readonly string[]).includes(from)
}

export function cleanFocusField(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  return trimmed === "" ? undefined : trimmed
}

export function mergeFocusField(incoming: string | undefined, existing: string | undefined): string | null {
  return incoming ?? cleanFocusField(existing) ?? null
}

export function normalizeFocusText(text: string): string {
  return text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .replace(/[\s.。!！,，;；:：、]+$/u, "")
    .trim()
}

export function isStale(item: FocusItem, now: Date): boolean {
  if (item.state !== "open" && item.state !== "doing" && item.state !== "blocked") return false
  const updated = Date.parse(item.updatedAt)
  if (!Number.isFinite(updated)) return false
  return now.getTime() - updated > STALE_MS
}

export function isFocusUnread(item: Pick<FocusItem, "state" | "deliveredAt" | "ackedAt">): boolean {
  if (item.state !== "done" && item.state !== "dropped") return false
  const delivered = cleanFocusField(item.deliveredAt)
  if (delivered === undefined) return false
  const acked = cleanFocusField(item.ackedAt)
  if (acked === undefined) return true
  const deliveredMs = Date.parse(delivered)
  const ackedMs = Date.parse(acked)
  if (Number.isFinite(deliveredMs) && Number.isFinite(ackedMs)) return deliveredMs > ackedMs
  return delivered > acked
}

export function compareUnreadFocus(
  a: Pick<FocusItem, "id" | "deliveredAt">,
  b: Pick<FocusItem, "id" | "deliveredAt">,
): number {
  const delivered = (b.deliveredAt ?? "").localeCompare(a.deliveredAt ?? "")
  if (delivered !== 0) return delivered
  return a.id.localeCompare(b.id)
}

export function compareFocus(a: FocusItem, b: FocusItem): number {
  return compareDisplayFocus(a, b, { newestFirst: true, seqTiebreak: true })
}

interface DisplayOrderOptions {
  rank?: Record<FocusState, number>
  newestFirst?: boolean
  seqTiebreak?: boolean
  staleFirst?: boolean
  now?: Date
  pendingRevisions?: (item: FocusItem) => number
}

function compareDisplayFocus(a: FocusItem, b: FocusItem, opts: DisplayOrderOptions = {}): number {
  const rank = opts.rank ?? FOCUS_ORDER
  if (opts.staleFirst === true) {
    const now = opts.now ?? new Date()
    const stale = Number(isStale(b, now)) - Number(isStale(a, now))
    if (stale !== 0) return stale
  }
  const state = rank[a.state] - rank[b.state]
  if (state !== 0) return state
  const waiting = Number(pendingRevisionCount(b, opts) > 0) - Number(pendingRevisionCount(a, opts) > 0)
  if (waiting !== 0) return waiting
  const updated =
    opts.newestFirst === true ? b.updatedAt.localeCompare(a.updatedAt) : a.updatedAt.localeCompare(b.updatedAt)
  if (updated !== 0) return updated
  if (opts.seqTiebreak === true) {
    const seq = (b.seq ?? 0) - (a.seq ?? 0)
    if (seq !== 0) return seq
  }
  return a.id.localeCompare(b.id)
}

export function orderFocusForDisplay(items: FocusItem[], opts: DisplayOrderOptions = {}): FocusItem[] {
  return [...items].sort((a, b) => compareDisplayFocus(a, b, opts))
}

function pendingRevisionCount(item: FocusItem, opts: DisplayOrderOptions): number {
  const counted = opts.pendingRevisions?.(item)
  if (counted !== undefined) return counted
  return item.pendingRevisions ?? 0
}

export function goalProgress(states: readonly FocusState[]): GoalChildProgress {
  let done = 0
  let dropped = 0
  for (const state of states) {
    if (state === "done") done += 1
    else if (state === "dropped") dropped += 1
  }
  return { total: states.length, done, dropped, active: Math.max(0, states.length - done - dropped) }
}
