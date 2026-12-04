import type { ConditionCheck } from "./conditions.ts"

export const FOCUS_STATES = ["open", "doing", "blocked", "review", "done", "dropped"] as const
export type FocusState = (typeof FOCUS_STATES)[number]

export const BLOCKED_REF_KINDS = ["focus", "job", "proposal", "user", "signal", "condition"] as const

export type BlockedRef =
  | { kind: "focus"; id: string }
  | { kind: "job"; id: string }
  | { kind: "proposal"; id: string }
  | { kind: "user"; note: string; id?: string }
  | { kind: "signal"; name: string; until: string }
  | { kind: "condition"; id: string; check: ConditionCheck; target: string; expect?: string }

export type EvidenceRefKind = "job" | "proposal"

export interface EvidenceRef {
  kind: EvidenceRefKind
  id: string
}

export type FocusEvidence = string | EvidenceRef

export type FocusWriteOutcome = "created" | "reused-key" | "reused-name" | "updated"
