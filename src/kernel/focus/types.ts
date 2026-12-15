import type { FocusCheck } from "./checks.ts"

export const CONDITION_CHECKS = ["signal", "file", "http", "command"] as const

export type ConditionCheck = (typeof CONDITION_CHECKS)[number]

export const FOCUS_STATES = ["open", "doing", "blocked", "review", "done", "dropped"] as const

export type FocusState = (typeof FOCUS_STATES)[number]

export const AGENT_FOCUS_STATES = ["open", "blocked", "review", "done", "dropped"] as const

export type AgentFocusState = (typeof AGENT_FOCUS_STATES)[number]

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

export interface FocusStage {
  id: string
  title: string
}

export interface FocusProgress {
  plan?: FocusStage[]
  stage?: string
  checkpoint?: string
}

export const FOCUS_DISPATCH_KINDS = ["delegate", "self-edit"] as const

export type FocusDispatchKind = (typeof FOCUS_DISPATCH_KINDS)[number]

export const FOCUS_KINDS = ["goal", "task", "decision"] as const

export type FocusKind = (typeof FOCUS_KINDS)[number]

export interface FocusItem extends FocusProgress {
  id: string
  text: string
  title?: string
  state: FocusState
  updatedAt: string
  evidence?: FocusEvidence[]

  parent?: string

  key?: string

  parentProposalId?: string

  seq?: number

  source?: string
  accept?: string
  checks?: FocusCheck[]
  why?: string
  reason?: string

  blockedBy?: BlockedRef[]

  dispatchKind?: FocusDispatchKind

  kind?: FocusKind

  schedule?: string

  repo?: string

  deliverable?: string

  originSeqs?: number[]

  leaseJobId?: string

  leaseUntil?: string

  leaseAttempt?: number

  nextCheckAt?: string

  watchdogRenewals?: number

  watchdogNote?: string

  relayCount?: number

  pendingRevisions?: number

  deliveredAt?: string

  ackedAt?: string

  ackedBy?: string

  noticeSeq?: number

  noticeSummary?: string
}

export interface ResolvedRef {
  kind: BlockedRef["kind"]
  id: string
  met: boolean
  detail: string
}

export interface BlockedEvaluation {
  ready: boolean
  blockedBy: ResolvedRef[]
}

export const SCHEDULER_TICK_SOURCES = ["turn", "job", "focus", "proposal", "ticker"] as const

export type SchedulerTickSource = (typeof SCHEDULER_TICK_SOURCES)[number]

export type SchedulerDispatchPath = "delegate" | "self-edit"

export type SchedulerHeldReason = "turnRunning" | "jobRunning"

export type SchedulerPumpReason =
  | "no-ready"
  | "agent-in-progress"
  | "turn-running"
  | "already-pumping"
  | "cooldown"
  | "wake-cap"
  | "no-slot"
  | "no-worker"
  | "dispatch-failed"
  | "all-exhausted"
  | "backed-off"

export interface SchedulerBudgetState {
  paused: boolean
  reason: string | null
  todayTokens: number
  todayBillableTokens: number
  budget: number
}

export interface SchedulerReadiness {
  ready: FocusItem[]
  waiting: FocusItem[]
}

export const MAX_FOCUS_STAGE_LABEL = 24

export const MAX_FOCUS_CHECKPOINT_LINE = 48

export function isConditionCheck(value: unknown): value is ConditionCheck {
  return typeof value === "string" && (CONDITION_CHECKS as readonly string[]).includes(value)
}
