import { focusAgeBucket, focusAgeDays as ageDays } from "../kernel/focus/view.ts"

export function focusAgeDays(updatedAt: string, now: Date = new Date()): number {
  return ageDays(updatedAt, now)
}

export { focusAgeBucket }
