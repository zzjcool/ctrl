import type { ActorFocusRecord } from "../memory/focus-actor-ledger.ts"
import type { MemoryDb } from "../memory/store-sqlite.ts"
import type { FocusOpenInput } from "../focus/service-helpers.ts"
import type { TriggerRecord, TriggerRunRecord, TriggerView } from "./types.ts"

export interface TriggerNotice {
  triggerId: string
  triggerName: string
  kind: "failed" | "missed" | "daily_limit" | "auto_paused"
  summary: string
  dedupeKey: string
}

export interface TriggerServiceDeps {
  db: MemoryDb
  ctrlRoot: string
  workspace?: string
  openFocus: (input: FocusOpenInput) => Promise<ActorFocusRecord>
  notify?: (notice: TriggerNotice) => void
  getGlobalTimeZone: () => string
  isPaused?: () => boolean
  onChange?: () => void
  now?: () => Date
  log?: (line: string) => void
}

export type TriggerViewWithTimezone = TriggerView & { effectiveTimezone: string; timezoneInherited: boolean }

export interface TriggerRunOutcome {
  outcome: "created" | "skipped" | "failed"
  item: TriggerViewWithTimezone
  run: TriggerRunRecord
}

export interface TriggerProcessSummary {
  processed: number
  created: number
  skipped: number
  failed: number
  missed: number
}

export interface TriggerService {
  listTriggers(): TriggerViewWithTimezone[]
  getTrigger(id: string): { item: TriggerViewWithTimezone; runs: TriggerRunRecord[] }
  listRuns(id: string, limit?: number): TriggerRunRecord[]
  createTrigger(raw: unknown, createdBy: string): Promise<TriggerViewWithTimezone>
  updateTrigger(id: string, raw: unknown): Promise<TriggerViewWithTimezone>
  deleteTrigger(id: string): Promise<void>
  pauseTrigger(id: string): Promise<TriggerViewWithTimezone>
  resumeTrigger(id: string): Promise<TriggerViewWithTimezone>
  runNow(id: string): Promise<TriggerRunOutcome>
  preview(raw: unknown): { timezone: string; expr: string; nextRuns: string[] }
  processDue(nowMs?: number): Promise<TriggerProcessSummary>
  nextDueAt(): number | null
  recoverInterrupted(nowMs?: number): Promise<number>
}

export type { TriggerRecord, TriggerRunRecord, TriggerView }
