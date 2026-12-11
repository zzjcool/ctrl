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

export const DEFAULT_FOCUS_LIMIT = 10
export const MAX_FOCUS_LIMIT = 50

export const STALE_MS = 3 * 24 * 60 * 60 * 1000

export interface GoalChildProgress {
  total: number
  done: number
  dropped: number
  active: number
}

export const FOCUS_TRANSITIONS: Record<FocusState, FocusState[]> = {
  open: ["doing", "review", "blocked", "dropped"],
  doing: ["review", "blocked", "open", "dropped"],
  blocked: ["doing", "done", "dropped"],
  review: ["done", "open", "blocked"],
  done: ["open"],
  dropped: ["open"],
}

export type FocusSyncOrigin = "applied" | "closed"

export const SYNC_FOCUS_EDGES: Record<FocusSyncOrigin, Partial<Record<FocusState, FocusState[]>>> = {
  applied: { blocked: ["review"], done: ["review"] },
  closed: { done: ["blocked"] },
}

export const SYSTEM_FOCUS_TRANSITIONS: Record<FocusState, FocusState[]> = {
  open: ["doing", "review", "blocked", "done", "dropped"],
  doing: ["review", "blocked", "open", "done", "dropped"],
  blocked: ["doing", "review", "open", "done", "dropped"],
  review: ["doing", "done", "open", "blocked", "dropped"],
  done: ["open", "review", "blocked"],
  dropped: ["open", "done"],
}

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

export function allowedFocusMoves(from: FocusState, sync: FocusSyncOrigin | undefined): FocusState[] {
  const allowed = FOCUS_TRANSITIONS[from]
  if (sync === undefined) return allowed
  const added = SYNC_FOCUS_EDGES[sync][from] ?? []
  return [...allowed, ...added.filter((state) => !allowed.includes(state))]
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

export function compareFocus(a: FocusItem, b: FocusItem): number {
  return (
    FOCUS_ORDER[a.state] - FOCUS_ORDER[b.state] ||
    b.updatedAt.localeCompare(a.updatedAt) ||
    (b.seq ?? 0) - (a.seq ?? 0) ||
    a.id.localeCompare(b.id)
  )
}

export function promptFocusOrder(a: FocusItem, b: FocusItem, now: Date): number {
  return (
    Number(isStale(b, now)) - Number(isStale(a, now)) ||
    FOCUS_ORDER[a.state] - FOCUS_ORDER[b.state] ||
    a.updatedAt.localeCompare(b.updatedAt) ||
    a.id.localeCompare(b.id)
  )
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
