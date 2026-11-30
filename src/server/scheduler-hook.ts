import type { AppContext } from "./route-shared.ts"
import type { SchedulerSource } from "./scheduler.ts"

export function notifyScheduler(ctx: AppContext, source: SchedulerSource): void {
  try {
    ctx.scheduler?.notify(source)
  } catch (error) {
    process.stderr.write(`ctrl: scheduler notify failed (${source}): ${errorMessage(error)}\n`)
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
