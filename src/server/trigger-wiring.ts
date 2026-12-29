import { readAutonomyPaused } from "../memory/db.ts"
import { getIntSetting } from "../settings/settings.ts"
import { writeFocusNotice } from "./focus-notice.ts"
import { noticeWriter } from "./wake.ts"
import { createTriggerLeader, createTriggerScheduler } from "../triggers/scheduler.ts"
import { createTriggerService } from "../triggers/service.ts"
import type { TriggerNotice } from "../triggers/service-types.ts"
import { usageTimeZone } from "./usage-zone.ts"
import type { AppContext } from "./route-shared.ts"
import { errorMessage } from "../shared/strings.ts"
import { configuredText } from "./server-locale.ts"

function triggerPaused(ctx: AppContext): boolean {
  if (getIntSetting("triggersEnabled") === 0) return true
  const db = ctx.memory.handle()
  if (db === undefined) return false
  try {
    return readAutonomyPaused(db)
  } catch {
    return false
  }
}

function notifyTrigger(ctx: AppContext, notice: TriggerNotice): void {
  const writer = noticeWriter(ctx)
  const result = writeFocusNotice(
    writer,
    {
      focusId: `trigger-${notice.triggerId}`,
      kind: "failed",
      title: configuredText(`触发器「${notice.triggerName}」`, "server.trigger-0", [notice.triggerName]),
      summary: notice.summary,
    },
    notice.dedupeKey,
  )
  if (result.kind === "failed") {
    process.stderr.write(`ctrl: trigger notice could not be written: ${result.error}\n`)
  }
}

export function installTriggerRuntime(ctx: AppContext, schedulerEnabled = true): void {
  const db = ctx.memory.handle()
  if (db === undefined) return
  ctx.triggers = createTriggerService({
    db,
    ctrlRoot: ctx.root,
    workspace: ctx.workspace,
    openFocus: async (input) => {
      if (ctx.focusActors === undefined) throw new Error("focus actors are unavailable")
      return await ctx.focusActors.openFocus(input)
    },
    notify: (notice) => notifyTrigger(ctx, notice),
    getGlobalTimeZone: () => usageTimeZone(),
    isPaused: () => triggerPaused(ctx),
    onChange: () => ctx.triggerScheduler?.notify(),
    log: (line) => process.stderr.write(`ctrl: ${line}\n`),
  })
  if (!schedulerEnabled) return
  ctx.triggerScheduler = createTriggerScheduler({
    service: ctx.triggers,
    getTickMs: () => getIntSetting("triggersTickMs"),
    isPaused: () => triggerPaused(ctx),
    leader: createTriggerLeader(ctx.agentHome),
    log: (line) => process.stderr.write(`ctrl: ${line}\n`),
  })
}

export function startTriggerLoop(ctx: AppContext): void {
  try {
    ctx.triggerScheduler?.start()
  } catch (error) {
    process.stderr.write(`ctrl: trigger scheduler could not start: ${errorMessage(error)}\n`)
  }
}
