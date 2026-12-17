export { BLOCKED_REF_KINDS, FOCUS_STATES } from "../kernel/focus/types.ts"
export type {
  BlockedRef,
  EvidenceRef,
  EvidenceRefKind,
  FocusEvidence,
  FocusProgress,
  FocusStage,
  FocusState,
} from "../kernel/focus/types.ts"

export type FocusWriteOutcome = "created" | "reused-key" | "reused-name" | "updated"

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

export { MAX_FOCUS_CHECKPOINT_LINE, MAX_FOCUS_STAGE_LABEL } from "../kernel/focus/types.ts"

type FocusErrorCode = "missing-field" | "illegal-transition" | "cycle" | "unknown-parent" | "duplicate-key" | "invalid-check"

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
