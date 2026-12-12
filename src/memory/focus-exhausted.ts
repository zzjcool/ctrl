import { cleanFocusField } from "../kernel/focus/state.ts"
import type { FocusItem } from "../kernel/focus/types.ts"
import { getFocus } from "./focus-read.ts"
import { updateFocusWhyRow, type MemoryDb } from "./store-focus.ts"

export function noteFocusExhausted(db: MemoryDb, id: string, why: string): FocusItem | undefined {
  const note = cleanFocusField(why)
  if (note === undefined) return getFocus(db, id)
  updateFocusWhyRow(db, id, note)
  return getFocus(db, id)
}

export function clearFocusExhausted(
  db: MemoryDb,
  id: string,
  stale: (why: string) => boolean,
): FocusItem | undefined {
  const existing = getFocus(db, id)
  if (existing === undefined) return undefined
  if (stale(existing.why ?? "") !== true) return existing
  updateFocusWhyRow(db, id, null)
  return getFocus(db, id)
}

