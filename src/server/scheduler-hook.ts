import { SCHEDULER_FAILURE_PREFIX } from "../kernel/schedule/keys.ts"
import { deleteMetaPrefix } from "../memory/db.ts"
import type { AppContext } from "./route-shared.ts"
import type { SchedulerSource } from "./scheduler.ts"
import { errorMessage } from "../shared/strings.ts"
import { clearAttentionNotices } from "./wake.ts"

export function notifyScheduler(ctx: AppContext, source: SchedulerSource): void {
  try {
    ctx.scheduler?.notify(source)
  } catch (error) {
    process.stderr.write(`ctrl: scheduler notify failed (${source}): ${errorMessage(error)}\n`)
  }
}

export function clearSchedulerBackoff(ctx: AppContext, focusId: string | undefined): void {
  if (focusId === undefined || focusId === "") return
  const db = ctx.memory.handle()
  if (db === undefined) return
  try {
    deleteMetaPrefix(db, `${SCHEDULER_FAILURE_PREFIX}:${focusId}:`)
  } catch (error) {
    process.stderr.write(`ctrl: could not clear scheduler backoff for ${focusId}: ${errorMessage(error)}\n`)
  }
  clearAttentionNotices(ctx, focusId)
}

export function notifyFocusMutation(ctx: AppContext, focusId: string | undefined): void {
  clearSchedulerBackoff(ctx, focusId)
  notifyScheduler(ctx, "focus")
}
