import type { DatabaseSync } from "node:sqlite"
import { isTerminalFocusState } from "../kernel/focus/rules.ts"
import { isFocusWatchdogDue, watchdogPromptItem } from "../kernel/focus/watchdog.ts"
import type { WatchdogPromptItem } from "../kernel/focus/watchdog.ts"
import { getFocus } from "../memory/focus.ts"
import { findOpenQuestionOnFocus } from "../memory/questions.ts"
import { getIntSetting } from "../settings/settings.ts"
import { errorMessage } from "../shared/strings.ts"

export interface WatchdogFacts {
  nowMs: number
  watchdogMinutes: number
  maxRenewals: number
}

export function watchdogMinutesSetting(): number {
  const asked = getIntSetting("focusWatchdogMinutes")
  return Number.isFinite(asked) ? Math.max(0, Math.trunc(asked)) : 0
}

export function watchdogRenewalsSetting(): number {
  const asked = getIntSetting("focusWatchdogMaxRenewals")
  return Number.isFinite(asked) && asked >= 1 ? Math.trunc(asked) : 1
}

export function watchdogFacts(nowMs: number = Date.now()): WatchdogFacts {
  return { nowMs, watchdogMinutes: watchdogMinutesSetting(), maxRenewals: watchdogRenewalsSetting() }
}

export function refreshWatchdogItems(
  db: DatabaseSync | undefined,
  items: readonly WatchdogPromptItem[],
  facts: WatchdogFacts,
): WatchdogPromptItem[] {
  if (db === undefined || items.length === 0) return []
  try {
    return items.flatMap((item) => {
      const fresh = freshWatchdogItem(db, item, facts)
      return fresh === undefined ? [] : [fresh]
    })
  } catch (error) {
    process.stderr.write(`ctrl: the queued watchdog items could not be re-read: ${errorMessage(error)}\n`)
    return []
  }
}

function freshWatchdogItem(
  db: DatabaseSync,
  item: WatchdogPromptItem,
  facts: WatchdogFacts,
): WatchdogPromptItem | undefined {
  const row = getFocus(db, item.id)
  if (row === undefined || isTerminalFocusState(row.state)) return undefined
  if (item.updatedAt !== undefined && item.updatedAt !== row.updatedAt) return undefined
  if ((item.nextCheckAt ?? "") !== (row.nextCheckAt ?? "")) return undefined
  const hasOpenUserQuestion = findOpenQuestionOnFocus(db, item.id) !== undefined
  const due = isFocusWatchdogDue(row, { nowMs: facts.nowMs, watchdogMinutes: facts.watchdogMinutes, hasOpenUserQuestion })
  return due ? watchdogPromptItem(row, facts) : undefined
}
