import { countLimit } from "../limits.ts"
import type { ActorFocusState } from "./actor-state.ts"

export const FOCUS_DEPENDS_ON_MAX = 16

export const FOCUS_DEPENDS_ON_LIMIT = countLimit(FOCUS_DEPENDS_ON_MAX)

export const FOCUS_DEPENDS_ON_MAX_HARD = FOCUS_DEPENDS_ON_LIMIT.hard

export type FocusDependencyVerdict =
  | { status: "ready"; total: number; doneCount: number }
  | { status: "waiting"; total: number; doneCount: number; pendingIds: string[] }
  | { status: "failed"; total: number; doneCount: number; droppedIds: string[]; missingIds: string[] }

export function evaluateFocusDependencies(
  dependsOn: readonly string[],
  lookupState: (id: string) => ActorFocusState | undefined,
): FocusDependencyVerdict {
  const ids = uniqueIds(dependsOn)
  if (ids.length === 0) return { status: "ready", total: 0, doneCount: 0 }
  let doneCount = 0
  const pendingIds: string[] = []
  const droppedIds: string[] = []
  const missingIds: string[] = []
  for (const id of ids) {
    const state = lookupState(id)
    if (state === undefined) missingIds.push(id)
    else if (state === "done") doneCount += 1
    else if (state === "dropped") droppedIds.push(id)
    else pendingIds.push(id)
  }
  const total = ids.length
  if (droppedIds.length > 0 || missingIds.length > 0) {
    return { status: "failed", total, doneCount, droppedIds, missingIds }
  }
  if (pendingIds.length > 0) return { status: "waiting", total, doneCount, pendingIds }
  return { status: "ready", total, doneCount }
}

export function hasDependencyCycle(
  focusId: string,
  nextDependsOn: readonly string[],
  lookupDependsOn: (id: string) => readonly string[] | undefined,
): boolean {
  const visited = new Set<string>()
  const stack = [...nextDependsOn]
  while (stack.length > 0) {
    const current = stack.pop()
    if (current === undefined) continue
    if (current === focusId) return true
    if (visited.has(current)) continue
    visited.add(current)
    const next = lookupDependsOn(current)
    if (next === undefined) continue
    for (const dep of next) {
      if (!visited.has(dep)) stack.push(dep)
    }
  }
  return false
}

export function waitingDependencySummary(doneCount: number, total: number): string {
  return `等待前置任务完成（${doneCount}/${total}）`
}

function uniqueIds(dependsOn: readonly string[]): string[] {
  const seen = new Set<string>()
  const ids: string[] = []
  for (const raw of dependsOn) {
    const id = raw.trim()
    if (id === "" || seen.has(id)) continue
    seen.add(id)
    ids.push(id)
  }
  return ids
}
