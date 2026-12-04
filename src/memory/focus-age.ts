const DAY_MS = 24 * 60 * 60 * 1000

export function focusAgeDays(updatedAt: string, now: Date = new Date()): number {
  const at = Date.parse(updatedAt)
  if (!Number.isFinite(at)) return 0
  return Math.max(0, Math.floor((now.getTime() - at) / DAY_MS))
}

export function focusAgeBucket(days: number): string {
  if (days <= 1) return "0-1"
  if (days <= 3) return "2-3"
  if (days <= 7) return "4-7"
  return ">7"
}
