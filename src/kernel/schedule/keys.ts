export const SCHEDULER_ATTEMPT_PREFIX = "sched"

export const SCHEDULER_FAILURE_PREFIX = "schedfail"

export const SCHEDULER_DISPATCH_PREFIX = "schedwork"

export function schedulerDay(at: number): string {
  const when = new Date(at)
  const month = String(when.getMonth() + 1).padStart(2, "0")
  const day = String(when.getDate()).padStart(2, "0")
  return `${when.getFullYear()}-${month}-${day}`
}

export function schedulerAttemptKey(focusId: string, day: string): string {
  return `${SCHEDULER_ATTEMPT_PREFIX}:${focusId}:${day}`
}

export function schedulerFailureKey(focusId: string, day: string): string {
  return `${SCHEDULER_FAILURE_PREFIX}:${focusId}:${day}`
}

export function schedulerDispatchKey(focusId: string, day: string): string {
  return `${SCHEDULER_DISPATCH_PREFIX}:${focusId}:${day}`
}
