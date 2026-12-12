import { isRecord } from "./events.ts"
import {
  DEFAULT_FOCUS_LIMIT,
  DEFAULT_FOCUS_STATE,
  MAX_FOCUS_LIMIT,
  goalProgress,
  isFocusState,
  orderFocusForDisplay,
} from "../kernel/focus/state.ts"
import type { GoalChildProgress } from "../kernel/focus/state.ts"
import type { FocusItem, FocusState } from "../kernel/focus/types.ts"
import { clampLimit } from "../shared/strings.ts"
import { timed } from "../shared/slow-op.ts"
import { focusFromRow } from "./focus-from-row.ts"
import { withFocusLedgers } from "./focus-ledger.ts"
import {
  countUnsettledFocusRows,
  listFocusRows,
  listGoalChildStateRows,
  readFocusRow,
  type MemoryDb,
} from "./store-focus.ts"

export interface RefContext {
  db: MemoryDb
  agentHome?: string
}

export type RefSource = MemoryDb | RefContext

export interface ListFocusOptions {
  includeDone?: boolean
  states?: readonly FocusState[]
  limit?: number | "all"
}

export function refSource(source: RefSource): { db: MemoryDb; agentHome: string | undefined } {
  if ("db" in source) return { db: source.db, agentHome: source.agentHome }
  return { db: source, agentHome: undefined }
}

export function listFocus(db: MemoryDb, opts: ListFocusOptions = {}): FocusItem[] {
  const includeDone = opts.includeDone === true || opts.states !== undefined
  const limit = opts.limit === "all" ? undefined : clampLimit(opts.limit, DEFAULT_FOCUS_LIMIT, MAX_FOCUS_LIMIT)
  const rows = timed("focus.list", () => listFocusRows(db, includeDone)) as unknown[]
  const items = withFocusLedgers(
    db,
    rows
      .map(focusFromRow)
      .filter((item) => opts.states === undefined || opts.states.includes(item.state)),
  )
  return orderFocusForDisplay(items, { newestFirst: true, seqTiebreak: true }).slice(0, limit)
}

export function listSchedulableFocus(db: MemoryDb): FocusItem[] {
  const rows = timed("focus.schedulable", () => listFocusRows(db, false)) as unknown[]
  return orderFocusForDisplay(withFocusLedgers(db, rows.map(focusFromRow)), { newestFirst: true, seqTiebreak: true })
}

export function unsettledFocus(db: MemoryDb): FocusItem[] {
  return withFocusLedgers(db, (listFocusRows(db, false) as unknown[]).map(focusFromRow))
}

export function getFocus(db: MemoryDb, id: string): FocusItem | undefined {
  const row = readFocusRow(db, id)
  if (row === undefined) return undefined
  return withFocusLedgers(db, [focusFromRow(row)])[0]
}

export function openFocusCount(db: MemoryDb): number {
  const value = countUnsettledFocusRows(db)
  return typeof value === "bigint" ? Number(value) : typeof value === "number" ? value : 0
}

export function goalChildStates(db: MemoryDb, goalId: string): FocusState[] {
  const rows = listGoalChildStateRows(db, goalId) as unknown[]
  return rows.map((raw) => {
    const row = isRecord(raw) ? raw : {}
    return isFocusState(row.state) ? row.state : DEFAULT_FOCUS_STATE
  })
}

export function goalChildProgress(db: MemoryDb, goalId: string): GoalChildProgress {
  return goalProgress(goalChildStates(db, goalId))
}

