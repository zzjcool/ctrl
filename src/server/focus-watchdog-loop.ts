import type { DatabaseSync } from "node:sqlite"
import { watchdogPromptItem } from "../kernel/focus/watchdog.ts"
import type { WatchdogPromptItem } from "../kernel/focus/watchdog.ts"
import { listDueWatchdogFocus } from "../memory/focus-watchdog.ts"
import { findOpenQuestionOnFocus } from "../memory/questions.ts"
import { errorMessage } from "../shared/strings.ts"
import { scheduleWatchdogCheck } from "./inbox.ts"
import type { AppContext } from "./route-shared.ts"
import { watchdogFacts, watchdogMinutesSetting, watchdogRenewalsSetting } from "./watchdog-refresh.ts"

export { watchdogMinutesSetting, watchdogRenewalsSetting } from "./watchdog-refresh.ts"

export interface WatchdogSweepOptions {
  now?: number
  watchdogMinutes?: number
  maxRenewals?: number
  cooldownMs?: number
}

export function watchdogOwnsStalls(): boolean {
  return watchdogMinutesSetting() > 0
}

function watchdogDb(ctx: AppContext): DatabaseSync | undefined {
  try {
    return ctx.memory.handle()
  } catch (error) {
    process.stderr.write(`ctrl: the watchdog store is unavailable: ${errorMessage(error)}\n`)
    return undefined
  }
}

export function watchdogPromptItems(ctx: AppContext, options: WatchdogSweepOptions = {}): WatchdogPromptItem[] {
  const db = watchdogDb(ctx)
  if (db === undefined) return []
  const now = options.now ?? Date.now()
  const watchdogMinutes = options.watchdogMinutes ?? watchdogMinutesSetting()
  if (!(watchdogMinutes > 0)) return []
  const maxRenewals = options.maxRenewals ?? watchdogRenewalsSetting()
  try {
    const due = listDueWatchdogFocus(db, {
      now: new Date(now),
      watchdogMinutes,
      hasOpenUserQuestion: (focusId) => findOpenQuestionOnFocus(db, focusId) !== undefined,
    })
    return due.map((item) => watchdogPromptItem(item, { nowMs: now, watchdogMinutes, maxRenewals }))
  } catch (error) {
    process.stderr.write(`ctrl: the due watchdog focus could not be read: ${errorMessage(error)}\n`)
    return []
  }
}

export function sweepDueWatchdogFocus(ctx: AppContext, options: WatchdogSweepOptions = {}): number {
  const items = watchdogPromptItems(ctx, options)
  if (items.length === 0) return 0
  const facts = watchdogFacts(options.now ?? Date.now())
  const queued = scheduleWatchdogCheck(ctx, items, {
    now: facts.nowMs,
    watchdogMinutes: options.watchdogMinutes ?? facts.watchdogMinutes,
    maxRenewals: options.maxRenewals ?? facts.maxRenewals,
    ...(options.cooldownMs === undefined ? {} : { cooldownMs: options.cooldownMs }),
  })
  return queued ? items.length : 0
}
