import { randomUUID } from "node:crypto"
import { insertTriggerRunRow, readTriggerRow, readTriggerRunByScheduled, updateTriggerRow } from "../memory/store-triggers.ts"
import type { TriggerRow, TriggerRunRow } from "../memory/store-triggers.ts"
import { withMemorySavepoint } from "../memory/store-sqlite.ts"
import type { MemoryDb } from "../memory/store-sqlite.ts"
import type { FocusOpenInput } from "../focus/service-helpers.ts"
import { clipTriggerError, TRIGGER_MAX_CONSECUTIVE_FAILURES } from "./model.ts"
import type { TriggerNotice } from "./service-types.ts"
import type { TriggerKind, TriggerRecord } from "./types.ts"

export interface ClaimOutcome {
  run: TriggerRunRow
  trigger: TriggerRow
  outcome: "created" | "skipped" | "failed" | "missed"
  notice?: TriggerNotice
  previousStreak: number
  precheckWarning?: string
}

export function nowIsoOf(ms: number): string {
  return new Date(ms).toISOString()
}

export function parseMs(value: string | null): number | undefined {
  if (value === null || value === "") return undefined
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? ms : undefined
}

export function buildTemplateInput(template: TriggerRecord["template"]): FocusOpenInput {
  return {
    title: template.title,
    goal: template.goal,
    stages: template.stages,
    checks: template.checks,
    deployRequired: template.deployRequired,
    ...(template.role === undefined ? {} : { role: template.role }),
    ...(template.machine === undefined ? {} : { machine: template.machine }),
    ...(template.repo === undefined ? {} : { repo: template.repo }),
    ...(template.cwd === undefined ? {} : { cwd: template.cwd }),
    ...(template.tokenBudget === undefined ? {} : { tokenBudget: template.tokenBudget }),
    ...(template.maxSteps === undefined ? {} : { maxSteps: template.maxSteps }),
  }
}

export function templateJson(template: TriggerRecord["template"]): string {
  return JSON.stringify(template)
}

export function nextRunIsoFor(kind: TriggerKind, expr: string, timezone: string, nowMs: number, parseOnceInstant: (expr: string, timezone: string) => number | undefined, nextTriggerRunAt: (kind: TriggerKind, expr: string, timezone: string, nowMs: number) => number | undefined, includePastOnce = true): string | null {
  if (kind === "once") {
    const instant = parseOnceInstant(expr, timezone)
    if (instant === undefined) return null
    if (!includePastOnce && instant <= nowMs) return null
    return nowIsoOf(instant)
  }
  const next = nextTriggerRunAt(kind, expr, timezone, nowMs)
  return next === undefined ? null : nowIsoOf(next)
}

export function oncePreviewIso(expr: string, timezone: string, nowMs: number, count: number, parseOnceInstant: (expr: string, timezone: string) => number | undefined): string[] {
  const instant = parseOnceInstant(expr, timezone)
  if (instant === undefined || count < 1) return []
  return instant > nowMs ? [nowIsoOf(instant)] : []
}

function isoOf(ms: number): string {
  return new Date(ms).toISOString()
}

export function recordScheduleFailure(
  db: MemoryDb,
  row: TriggerRow,
  slotMs: number,
  nowMs: number,
  manual: boolean,
  error: string,
  emit: (notice: TriggerNotice | undefined) => void,
): ClaimOutcome | undefined {
  const slotIso = isoOf(slotMs)
  const nowIso = isoOf(nowMs)
  return withMemorySavepoint(db, "trigger_bad_schedule", (): ClaimOutcome | undefined => {
    const fresh = readTriggerRow(db, row.id) ?? row
    if (readTriggerRunByScheduled(db, row.id, slotIso) !== undefined) return undefined
    const run: TriggerRunRow = {
      id: `trn-${randomUUID()}`,
      trigger_id: row.id,
      scheduled_for: slotIso,
      claimed_at: nowIso,
      finished_at: nowIso,
      focus_id: null,
      status: "failed",
      skip_reason: null,
      error: clipTriggerError(error),
      duration_ms: 0,
      manual: manual ? 1 : 0,
    }
    insertTriggerRunRow(db, run)
    const nextRow: TriggerRow = {
      ...fresh,
      enabled: 0,
      next_run_at: null,
      last_run_at: nowIso,
      last_status: "failed",
      last_error: run.error,
      failure_streak: fresh.failure_streak + 1,
      updated_at: nowIso,
    }
    updateTriggerRow(db, nextRow)
    const notice = fresh.notify_failures !== 0
      ? {
          triggerId: fresh.id,
          triggerName: fresh.name,
          kind: "failed" as const,
          summary: `触发器时间配置无效，已自动暂停：${run.error}`,
          dedupeKey: `trigger:${fresh.id}:run:${run.id}:invalid`,
        }
      : undefined
    emit(notice)
    return { run, trigger: nextRow, outcome: "failed", notice: undefined, previousStreak: fresh.failure_streak }
  })
}

function claimStillCurrent(db: MemoryDb, row: TriggerRow, slotIso: string, manual: boolean): TriggerRow | undefined {
  const fresh = readTriggerRow(db, row.id)
  if (fresh === undefined) return undefined
  if (!manual && (fresh.enabled === 0 || fresh.next_run_at !== row.next_run_at)) return undefined
  if (readTriggerRunByScheduled(db, row.id, slotIso) !== undefined) return undefined
  return fresh
}

export function recordPrecheckSkip(
  db: MemoryDb,
  row: TriggerRow,
  record: TriggerRecord,
  slotMs: number,
  nowMs: number,
  nextAt: string | null,
  manual: boolean,
  skipReason: string,
  durationMs: number,
): ClaimOutcome | undefined {
  const slotIso = isoOf(slotMs)
  const nowIso = isoOf(nowMs)
  return withMemorySavepoint(db, "trigger_precheck_skip", (): ClaimOutcome | undefined => {
    const fresh = claimStillCurrent(db, row, slotIso, manual)
    if (fresh === undefined) return undefined
    const run: TriggerRunRow = {
      id: `trn-${randomUUID()}`,
      trigger_id: row.id,
      scheduled_for: slotIso,
      claimed_at: nowIso,
      finished_at: nowIso,
      focus_id: null,
      status: "skipped",
      skip_reason: clipTriggerError(skipReason),
      error: null,
      duration_ms: Math.max(0, Math.trunc(durationMs)),
      manual: manual ? 1 : 0,
    }
    insertTriggerRunRow(db, run)
    const onceDisable = !manual && (record.kind === "once" || nextAt === null)
    const nextRow: TriggerRow = {
      ...fresh,
      enabled: onceDisable ? 0 : fresh.enabled,
      next_run_at: manual ? fresh.next_run_at : nextAt,
      last_run_at: nowIso,
      last_status: "skipped",
      last_error: run.skip_reason,
      failure_streak: fresh.failure_streak,
      updated_at: nowIso,
    }
    updateTriggerRow(db, nextRow)
    return { run, trigger: nextRow, outcome: "skipped", previousStreak: fresh.failure_streak }
  })
}

function precheckFailureNotice(fresh: TriggerRow, run: TriggerRunRow, message: string, streak: number, autoPaused: boolean): TriggerNotice | undefined {
  if (fresh.notify_failures === 0) return undefined
  if (autoPaused) {
    return {
      triggerId: fresh.id,
      triggerName: fresh.name,
      kind: "auto_paused",
      summary: `连续 ${streak} 次未成功，已自动暂停；最近错误：${message}`,
      dedupeKey: `trigger:${fresh.id}:run:${run.id}:paused`,
    }
  }
  return {
    triggerId: fresh.id,
    triggerName: fresh.name,
    kind: "failed",
    summary: `运行失败：${message}`,
    dedupeKey: `trigger:${fresh.id}:run:${run.id}:failed`,
  }
}

export function recordPrecheckFailure(
  db: MemoryDb,
  row: TriggerRow,
  record: TriggerRecord,
  slotMs: number,
  nowMs: number,
  nextAt: string | null,
  manual: boolean,
  error: string,
  durationMs: number,
  emit: (notice: TriggerNotice | undefined) => void,
): ClaimOutcome | undefined {
  const slotIso = isoOf(slotMs)
  const nowIso = isoOf(nowMs)
  return withMemorySavepoint(db, "trigger_precheck_fail", (): ClaimOutcome | undefined => {
    const fresh = claimStillCurrent(db, row, slotIso, manual)
    if (fresh === undefined) return undefined
    const message = clipTriggerError(error)
    const run: TriggerRunRow = {
      id: `trn-${randomUUID()}`,
      trigger_id: row.id,
      scheduled_for: slotIso,
      claimed_at: nowIso,
      finished_at: nowIso,
      focus_id: null,
      status: "failed",
      skip_reason: null,
      error: message,
      duration_ms: Math.max(0, Math.trunc(durationMs)),
      manual: manual ? 1 : 0,
    }
    insertTriggerRunRow(db, run)
    const streak = fresh.failure_streak + 1
    const autoPaused = fresh.enabled !== 0 && streak >= TRIGGER_MAX_CONSECUTIVE_FAILURES
    const onceDisable = !manual && (record.kind === "once" || nextAt === null)
    const nextRow: TriggerRow = {
      ...fresh,
      enabled: autoPaused || onceDisable ? 0 : fresh.enabled,
      next_run_at: manual ? fresh.next_run_at : nextAt,
      last_run_at: nowIso,
      last_status: "failed",
      last_error: message,
      failure_streak: streak,
      updated_at: nowIso,
    }
    updateTriggerRow(db, nextRow)
    if (fresh.notify_failures !== 0) {
      emit({
        triggerId: fresh.id,
        triggerName: fresh.name,
        kind: "failed",
        summary: `运行失败：${message}`,
        dedupeKey: `trigger:${fresh.id}:run:${run.id}:failed`,
      })
      if (autoPaused) emit(precheckFailureNotice(fresh, run, message, streak, true))
    }
    return { run, trigger: nextRow, outcome: "failed", previousStreak: fresh.failure_streak }
  })
}
