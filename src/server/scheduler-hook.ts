import type { AppContext } from "./route-shared.ts"
import type { SchedulerSource } from "./scheduler.ts"
import { errorMessage } from "../shared/strings.ts"

export function notifyScheduler(ctx: AppContext, source: SchedulerSource): void {
  try {
    ctx.scheduler?.notify(source)
  } catch (error) {
    process.stderr.write(`ctrl: scheduler notify failed (${source}): ${errorMessage(error)}\n`)
  }
}
