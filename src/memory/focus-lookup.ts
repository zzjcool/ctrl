import { focusKeySlug } from "./focus-key.ts"
import type { FocusItem } from "./focus.ts"
import { listFocus } from "./focus.ts"
import type { MemoryDb } from "./store-focus.ts"

function liveFocus(db: MemoryDb): FocusItem[] {
  return listFocus(db, { limit: "all" }).filter((item) => item.state !== "done" && item.state !== "dropped")
}

export function findFocusByKey(db: MemoryDb, key: string, parent?: string): FocusItem | undefined {
  const wanted = focusKeySlug(key)
  if (wanted === "") return undefined
  const scope = parent ?? ""
  return liveFocus(db).find((item) => item.key === wanted && (item.parent ?? "") === scope)
}

export function focusIdsBlockedOnQuestion(db: MemoryDb, questionId: string): string[] {
  return liveFocus(db)
    .filter((item) => (item.blockedBy ?? []).some((ref) => ref.kind === "user" && ref.id === questionId))
    .map((item) => item.id)
}
