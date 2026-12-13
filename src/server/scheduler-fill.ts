import type { FocusItem } from "../memory/focus.ts"
import type { SchedulerDispatchPath, SchedulerPumpReason } from "../kernel/focus/types.ts"
import { errorMessage } from "../shared/strings.ts"
import { schedulerDispatchPath } from "./scheduler-task.ts"

export interface FillCandidate {
  item: FocusItem
  path: SchedulerDispatchPath
}

export interface FillPlan {
  candidates: FillCandidate[]
  inFlight: number
  exhausted?: FocusItem
  backedOff?: FocusItem
  cooling?: FocusItem
}

export interface FillPlanInput {
  ready: readonly FocusItem[]
  day: string
  now: number
  maxAttempts: number
  backoff: number
  selfEditBusy: boolean
  claimed: (id: string) => boolean
  attemptsOf: (id: string, day: string) => number
  failuresOf: (id: string, day: string) => number
  cooling: (id: string, now: number) => boolean
}

export interface FillRunContext {
  items: FocusItem[]
  slots: { running: number; max: number }
  day: string
  ready: number
  plan: FillPlan
}

export type FocusDispatch = (
  focusId: string,
  task: string,
  path?: SchedulerDispatchPath,
) => string | undefined | Promise<string | undefined>

export function dispatchFocus(input: {
  dispatch: FocusDispatch | undefined
  log: (line: string) => void
  focusId: string
  task: string
  path: SchedulerDispatchPath
}): string | undefined | Promise<string | undefined> {
  const dispatch = input.dispatch
  if (dispatch === undefined) return undefined
  try {
    const attempt = dispatch(input.focusId, input.task, input.path)
    if (attempt === undefined) return undefined
    if (typeof attempt !== "string") return attempt
    return attempt.trim() === "" ? undefined : attempt
  } catch (error) {
    input.log(`scheduler pump could not start a worker for ${input.focusId}: ${errorMessage(error)}`)
    return undefined
  }
}

export function planFillReady(input: FillPlanInput): FillPlan {
  const plan: FillPlan = { candidates: [], inFlight: 0 }
  let selfEditTaken = input.selfEditBusy
  for (const item of input.ready) {
    if (input.claimed(item.id)) {
      plan.inFlight += 1
      continue
    }
    if (input.attemptsOf(item.id, input.day) >= input.maxAttempts) {
      plan.exhausted ??= item
      continue
    }
    if (input.backoff > 0 && input.failuresOf(item.id, input.day) >= input.backoff) {
      plan.backedOff ??= item
      continue
    }
    const path = schedulerDispatchPath(item)
    if (path === "self-edit" && selfEditTaken) {
      plan.inFlight += 1
      continue
    }
    if (input.cooling(item.id, input.now)) {
      plan.cooling ??= item
      continue
    }
    if (path === "self-edit") selfEditTaken = true
    plan.candidates.push({ item, path })
  }
  return plan
}

export function fillSkipReason(plan: FillPlan): SchedulerPumpReason {
  if (plan.inFlight > 0) return "already-pumping"
  if (plan.exhausted !== undefined) return "all-exhausted"
  if (plan.backedOff !== undefined) return "backed-off"
  if (plan.cooling !== undefined) return "cooldown"
  return "backed-off"
}

export function fillStuckFocus(plan: FillPlan): FocusItem | undefined {
  if (plan.inFlight > 0) return undefined
  return plan.exhausted ?? plan.backedOff
}

export function fillCapacity(slots: { running: number; max: number }, pending: number): number {
  return Math.max(0, Math.trunc(slots.max) - Math.trunc(slots.running) - Math.max(0, Math.trunc(pending)))
}

export function pruneCooldowns(times: Map<string, number>, now: number, cooldownMs: number): void {
  const cutoff = now - Math.max(0, cooldownMs)
  for (const [id, at] of times) {
    if (at <= cutoff) times.delete(id)
  }
}
