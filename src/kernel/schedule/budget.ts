import type { SchedulerBudgetState } from "../focus/types.ts"

export const SCHEDULER_BUDGET_SPENT_REASON = "daily token budget is spent"

export function schedulerBudgetState(
  todayTokens: number,
  todayBillableTokens: number,
  budget: number,
): SchedulerBudgetState {
  const used = Math.max(0, Math.trunc(todayBillableTokens))
  const limit = Math.max(0, Math.trunc(budget))
  const paused = limit > 0 && used >= limit
  return {
    paused,
    reason: paused ? SCHEDULER_BUDGET_SPENT_REASON : null,
    todayTokens: Math.max(0, Math.trunc(todayTokens)),
    todayBillableTokens: used,
    budget: limit,
  }
}
