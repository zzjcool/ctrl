export interface SchedulerDebounceWindow {
  debounceMs: number
  openedAt: number | null
}

export function debounceMsFor(state: SchedulerDebounceWindow, now: number): number {
  const span = Number.isFinite(state.debounceMs) ? Math.max(0, Math.trunc(state.debounceMs)) : 0
  if (state.openedAt === null) return span
  const elapsed = now - state.openedAt
  if (!Number.isFinite(elapsed) || elapsed <= 0) return span
  return Math.max(0, span - Math.trunc(elapsed))
}
