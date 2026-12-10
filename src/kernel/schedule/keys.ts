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

export function schedulerExhaustedWhy(maxAttempts: number): string {
  return `今日自动调度 ${maxAttempts} 次未完成，明天自动重试`
}

export function schedulerFailureKey(focusId: string, day: string): string {
  return `${SCHEDULER_FAILURE_PREFIX}:${focusId}:${day}`
}

export function schedulerDispatchKey(focusId: string, day: string): string {
  return `${SCHEDULER_DISPATCH_PREFIX}:${focusId}:${day}`
}

export function schedulerExhaustedNote(text: string): boolean {
  return /^今日自动调度 \d+ 次未完成，明天自动重试$/u.test(text.trim())
}
