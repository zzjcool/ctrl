import type { DatabaseSync } from "node:sqlite"
import { upsertFocus } from "./focus.ts"
import type { FocusItem, UpsertFocusInput } from "./focus.ts"

export type FocusWriteOutcome = "created" | "reused-key" | "reused-name" | "updated"

export interface FocusWriteResult {
  item: FocusItem
  outcome: FocusWriteOutcome
}

export function writeFocus(db: DatabaseSync, input: UpsertFocusInput): FocusWriteResult {
  return { item: upsertFocus(db, input), outcome: "updated" }
}
