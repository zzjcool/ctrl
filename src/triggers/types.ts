import type { FocusCheck } from "../kernel/focus/checks.ts"

export const TRIGGER_KINDS = ["cron", "every", "once"] as const

export type TriggerKind = (typeof TRIGGER_KINDS)[number]

export const TRIGGER_OVERLAPS = ["skip", "allow"] as const

export type TriggerOverlap = (typeof TRIGGER_OVERLAPS)[number]

export const TRIGGER_CATCH_UPS = ["skip", "once_within"] as const

export type TriggerCatchUp = (typeof TRIGGER_CATCH_UPS)[number]

export const TRIGGER_RUN_STATUSES = ["created", "skipped", "failed", "missed"] as const

export type TriggerRunStatus = (typeof TRIGGER_RUN_STATUSES)[number]

export interface CronTriggerSchedule {
  kind: "cron"
  minutes: number[]
  hours: number[]
  days: number[]
  months: number[]
  weekdays: number[]
  anyDays: boolean
  anyWeekdays: boolean
}

export interface EveryTriggerSchedule {
  kind: "every"
  everyMs: number
}

export interface OnceTriggerSchedule {
  kind: "once"
  atMs: number
}

export type TriggerSchedule = CronTriggerSchedule | EveryTriggerSchedule | OnceTriggerSchedule

export type TriggerScheduleParseResult =
  | { ok: true; spec: TriggerSchedule; expr: string }
  | { ok: false; error: string }

export type TriggerPrecheckOnError = "run" | "fail"

export interface TriggerPrecheck {
  command: string
  timeoutMs?: number
  onError?: TriggerPrecheckOnError
}

export interface TriggerTemplate {
  title: string
  goal: string
  stages: string[]
  role?: string
  machine?: string
  repo?: string
  cwd?: string
  checks: FocusCheck[]
  deployRequired: boolean
  tokenBudget?: number
  maxSteps?: number
  precheck?: TriggerPrecheck
}

export interface TriggerRecord {
  id: string
  name: string
  kind: TriggerKind
  expr: string
  timezone: string | null
  enabled: boolean
  template: TriggerTemplate
  overlap: TriggerOverlap
  catchUp: TriggerCatchUp
  graceMs: number | null
  maxRunsPerDay: number | null
  notifyFailures: boolean
  nextRunAt: string | null
  lastRunAt: string | null
  lastStatus: TriggerRunStatus | null
  lastError: string | null
  failureStreak: number
  createdBy: string
  createdAt: string
  updatedAt: string
  effectiveTimezone: string
}

export interface TriggerRunRecord {
  id: string
  triggerId: string
  scheduledFor: string
  claimedAt: string
  finishedAt: string | null
  durationMs: number
  status: TriggerRunStatus
  focusId: string | null
  skipReason: string | null
  error: string | null
  manual: boolean
}

export interface TriggerUsage {
  calls: number
  promptTokens: number
  completionTokens: number
  totalTokens: number
}

export interface TriggerView {
  id: string
  name: string
  kind: TriggerKind
  expr: string
  timezone: string
  effectiveTimezone?: string
  timezoneInherited: boolean
  enabled: boolean
  template: TriggerTemplate
  overlap: TriggerOverlap
  catchUp: TriggerCatchUp
  graceMs: number | null
  maxRunsPerDay: number | null
  notifyFailures: boolean
  nextRunAt: string | null
  lastRunAt: string | null
  lastStatus: TriggerRunStatus | null
  lastError: string | null
  failureStreak: number
  createdBy: string
  createdAt: string
  updatedAt: string
  usage: TriggerUsage
}
