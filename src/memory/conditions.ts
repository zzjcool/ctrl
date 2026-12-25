import { conditionFromRow } from "../kernel/ask/conditions.ts"
import type { ConditionState } from "../kernel/ask/conditions.ts"
import { ensureFocusConditionsTable as ensureFocusConditionsTableIn, readConditionRow } from "./store-ask.ts"
import type { MemoryDb } from "./store-sqlite.ts"

export {
  CONDITION_CHECKS,
  CONDITION_MAX_TARGET_CHARS,
  CONDITION_UNCHECKED,
  FOCUS_CONDITIONS_TABLE,
  conditionFromRow,
  conditionKey,
  conditionRefsIn,
  conditionState,
  isConditionCheck,
  isConditionRef,
} from "../kernel/ask/conditions.ts"
export type {
  ConditionCheck,
  ConditionOutcome,
  ConditionRef,
  ConditionState,
} from "../kernel/ask/conditions.ts"

export function ensureFocusConditionsTable(db: MemoryDb): void {
  ensureFocusConditionsTableIn(db)
}

export function readConditionState(db: MemoryDb, key: string): ConditionState | undefined {
  try {
    const row = readConditionRow(db, key)
    return row === undefined ? undefined : conditionFromRow(row)
  } catch {
    return undefined
  }
}
