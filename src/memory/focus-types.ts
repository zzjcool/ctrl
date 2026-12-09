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

export interface FocusStage {
  id: string
  title: string
}

export interface FocusProgress {
  plan?: FocusStage[]
  stage?: string
  checkpoint?: string
}

export interface FocusProgressInput {
  plan?: unknown
  stage?: unknown
  checkpoint?: unknown
  clearPlan?: boolean
  requireCheckpointOnHandoff?: boolean
}

export interface FocusProgressRow {
  plan?: string | null
  stage?: string | null
  checkpoint?: string | null
}

export const MAX_FOCUS_PLAN_STAGES = 8

export const MAX_FOCUS_STAGE_ID = 24

export const MAX_FOCUS_STAGE_TITLE = 40

export const MAX_FOCUS_CHECKPOINT = 200

export const MAX_FOCUS_STAGE_LABEL = 24

export const MAX_FOCUS_CHECKPOINT_LINE = 48

export const FOCUS_STAGE_ID = new RegExp(`^[a-z0-9-]{1,${MAX_FOCUS_STAGE_ID}}$`, "u")

export type FocusErrorCode = "missing-field" | "illegal-transition" | "cycle" | "unknown-parent" | "duplicate-key"

export class FocusError extends Error {
  readonly code: FocusErrorCode
  readonly field: string | undefined

  constructor(code: FocusErrorCode, message: string, field?: string) {
    super(message)
    this.name = "FocusError"
    this.code = code
    this.field = field
  }
}
