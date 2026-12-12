import { pumpableState, readyQueue } from "../kernel/schedule/readiness.ts"
import type { BlockedRef, ResolvedRef } from "../kernel/focus/types.ts"
import type { FocusItem } from "../memory/focus.ts"

export interface SchedulerReadinessView {
  ready: number
  oldestReadyWaitMs: number | null
}

export function schedulerReadinessView(
  items: readonly FocusItem[],
  resolve: (ref: BlockedRef) => ResolvedRef,
  now: number,
): SchedulerReadinessView {
  try {
    const ready = readyQueue([...items], resolve, { open: pumpableState })
    let oldest: number | null = null
    for (const item of ready) {
      const at = Date.parse(item.updatedAt)
      if (!Number.isFinite(at)) continue
      const waited = Math.max(0, now - at)
      if (oldest === null || waited > oldest) oldest = waited
    }
    return { ready: ready.length, oldestReadyWaitMs: oldest }
  } catch {
    return { ready: 0, oldestReadyWaitMs: null }
  }
}
