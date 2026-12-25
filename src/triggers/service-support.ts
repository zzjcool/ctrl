import { randomUUID } from "node:crypto"
import { insertTriggerRunRow, readTriggerRow, readTriggerRunByScheduled, updateTriggerRow } from "../memory/store-triggers.ts"
import type { TriggerRow, TriggerRunRow } from "../memory/store-triggers.ts"
import { withMemorySavepoint } from "../memory/store-sqlite.ts"
import type { MemoryDb } from "../memory/store-sqlite.ts"
import { clipTriggerError } from "./model.ts"
import type { TriggerNotice } from "./service-types.ts"

export interface ClaimOutcome {
  run: TriggerRunRow
  trigger: TriggerRow
  outcome: "created" | "skipped" | "failed" | "missed"
  notice?: TriggerNotice
  previousStreak: number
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
