import type { DatabaseSync } from "node:sqlite"
import { isRecord } from "./events.ts"

export const DREAM_MAX_LESSONS_PER_DAY = 40

export const DREAM_MAX_FACTS_PER_DAY = 30

export const DREAM_MAX_EVENTS_PER_DAY = 20

export const DREAM_BUDGET_IMPORTANCE_FLOOR = 0.9

export const DREAM_DAILY_LIMITS: Record<string, number> = {
  event: DREAM_MAX_EVENTS_PER_DAY,
  fact: DREAM_MAX_FACTS_PER_DAY,
  lesson: DREAM_MAX_LESSONS_PER_DAY,
}

export interface DreamBudget {
  limit: (kind: string) => number | undefined
  used: (kind: string) => number
  allow: (kind: string, importance?: number) => boolean
}

export function dreamDayBounds(now: Date): { start: string; end: string } {
  const start = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())
  return { start: new Date(start).toISOString(), end: new Date(start + 86_400_000).toISOString() }
}

export function openDreamBudget(db: DatabaseSync, now: Date): DreamBudget {
  const bounds = dreamDayBounds(now)
  const counts = new Map<string, number>()
  const used = (kind: string): number => {
    const cached = counts.get(kind)
    if (cached !== undefined) return cached
    const row = db
      .prepare(
        "SELECT COUNT(*) AS n FROM memories WHERE kind = ? AND created_at >= ? AND created_at < ?",
      )
      .get(kind, bounds.start, bounds.end)
    const value = isRecord(row) && typeof row.n === "number" ? row.n : 0
    counts.set(kind, value)
    return value
  }
  return {
    limit(kind) {
      return DREAM_DAILY_LIMITS[kind]
    },
    used,
    allow(kind, importance) {
      const limit = DREAM_DAILY_LIMITS[kind]
      if (limit === undefined) return true
      if ((importance ?? 0) >= DREAM_BUDGET_IMPORTANCE_FLOOR) return true
      const current = used(kind)
      if (current >= limit) return false
      counts.set(kind, current + 1)
      return true
    },
  }
}
