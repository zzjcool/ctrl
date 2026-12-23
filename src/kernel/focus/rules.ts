import { charLimit } from "../limits.ts"
import { normalizeMemoryText } from "../text.ts"
import type { BlockedEvaluation, FocusEvidence, FocusItem, FocusState, ResolvedRef } from "./types.ts"

export const FOCUS_KEY_MAX = 64

export const FOCUS_KEY_LIMIT = charLimit(FOCUS_KEY_MAX)

export const FOCUS_KEY_MAX_HARD = FOCUS_KEY_LIMIT.hard

export function focusKeySlugFull(raw: string): string {
  return normalizeMemoryText(raw)
    .replace(/[?？]+$/u, "")
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .replace(/-{2,}/gu, "-")
    .replace(/^-+|-+$/gu, "")
}

export function focusKeySlug(raw: string): string {
  return focusKeySlugFull(raw).slice(0, FOCUS_KEY_MAX_HARD)
}

export const TERMINAL_FOCUS_STATES = ["done", "dropped"] as const
type TerminalFocusState = (typeof TERMINAL_FOCUS_STATES)[number]

export const SETTLED_FOCUS_STATES = TERMINAL_FOCUS_STATES
type SettledFocusState = TerminalFocusState

export const DEPENDENCY_MET_FOCUS_STATES = ["done", "dropped", "review"] as const
type DependencyMetFocusState = (typeof DEPENDENCY_MET_FOCUS_STATES)[number]

export const SCHEDULABLE_FOCUS_STATES = ["open", "doing", "review"] as const

export const PUMPABLE_FOCUS_STATES = ["open", "review"] as const

export const AGENT_OWNED_FOCUS_STATES = ["doing"] as const

export function isTerminalFocusState(value: unknown): value is TerminalFocusState {
  return typeof value === "string" && (TERMINAL_FOCUS_STATES as readonly string[]).includes(value)
}

export function isSettledFocusState(value: unknown): value is SettledFocusState {
  return typeof value === "string" && (SETTLED_FOCUS_STATES as readonly string[]).includes(value)
}

export function isDependencyMetFocusState(value: unknown): value is DependencyMetFocusState {
  return typeof value === "string" && (DEPENDENCY_MET_FOCUS_STATES as readonly string[]).includes(value)
}

export function isSchedulableFocusState(state: FocusState): boolean {
  return (SCHEDULABLE_FOCUS_STATES as readonly string[]).includes(state)
}

export function isPumpableFocusState(state: FocusState): boolean {
  return (PUMPABLE_FOCUS_STATES as readonly string[]).includes(state)
}

export function isAgentOwnedFocusState(state: FocusState): boolean {
  return (AGENT_OWNED_FOCUS_STATES as readonly string[]).includes(state)
}

export function evaluateBlocked(item: FocusItem, refs: ResolvedRef[]): BlockedEvaluation {
  const declared = item.blockedBy ?? []
  const short = declared.length > refs.length
  return { ready: !short && refs.every((ref) => ref.met), blockedBy: refs }
}

export function evidenceText(entry: FocusEvidence): string {
  return typeof entry === "string" ? entry : `${entry.kind} ${entry.id}`
}

export function hasAppliedEvidence(item: FocusItem): boolean {
  return (item.evidence ?? []).some((entry) => evidenceText(entry).startsWith("applied:"))
}
