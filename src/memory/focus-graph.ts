import { focusCycleFrom, parentChainFrom } from "../kernel/focus/graph.ts"
import type { BlockedRef } from "../kernel/focus/types.ts"
import { FocusError } from "./focus-types.ts"
import { getFocus } from "./focus-read.ts"
import type { MemoryDb } from "./store-focus.ts"

export function focusCycle(db: MemoryDb, id: string, refs: BlockedRef[]): string | undefined {
  return focusCycleFrom((node) => getFocus(db, node), id, refs)
}

export function assertNoFocusCycle(db: MemoryDb, id: string, refs: BlockedRef[]): void {
  const chain = focusCycle(db, id, refs)
  if (chain !== undefined) throw new FocusError("cycle", `focus cycle: ${chain}`, "blocked_by")
}

function parentChain(db: MemoryDb, start: string, node: string, path: string[]): string[] | undefined {
  return parentChainFrom((id) => getFocus(db, id), start, node, path)
}

export function assertFocusParent(db: MemoryDb, id: string, parent: string | undefined): void {
  if (parent === undefined) return
  if (parent === id) throw new FocusError("cycle", `focus cycle: ${id} -> ${parent}`, "parent")
  if (getFocus(db, parent) === undefined) {
    throw new FocusError("unknown-parent", `parent focus ${parent} does not exist`, "parent")
  }
  const chain = parentChain(db, id, parent, [id])
  if (chain !== undefined) throw new FocusError("cycle", `focus cycle: ${chain.join(" -> ")}`, "parent")
}

