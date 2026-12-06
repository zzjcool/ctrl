import type { DatabaseSync } from "node:sqlite"

export const DEFAULT_HALF_LIFE_DAYS = 75

export const KIND_HALF_LIFE_DAYS: Readonly<Record<string, number>> = {
  preference: 365,
  decision: 365,
  lesson: 180,
  skill: 180,
  fact: 75,
  event: 10,
}

export const RECALL_FRESHNESS_HALF_LIFE_DAYS = 14

export const REINFORCE_ACCESS_STEP = 1

export const ACCESS_ACTIVATION_WEIGHT = 0.25

export const MAX_REINFORCE_IDS = 100

export interface DecayInput {
  kind: string
  updatedAt: string
  pinned?: boolean
  accessCount?: number
  lastRecalledAt?: string
}

export function halfLifeDays(kind: string): number {
  return KIND_HALF_LIFE_DAYS[kind] ?? DEFAULT_HALF_LIFE_DAYS
}

export function effectiveHalfLifeDays(kind: string, accessCount: number): number {
  const base = halfLifeDays(kind)
  const recalls = Math.log1p(Math.max(0, accessCount)) / 2
  return base * (1 + recalls)
}

export function daysSince(iso: string, now: Date): number {
  const at = Date.parse(iso)
  if (!Number.isFinite(at)) return 0
  return Math.max(0, (now.getTime() - at) / 86_400_000)
}

export function decayFactor(row: DecayInput, now: Date): number {
  if (row.pinned === true) return 1
  const days = daysSince(row.updatedAt, now)
  if (days === 0) return 1
  return Math.pow(0.5, days / effectiveHalfLifeDays(row.kind, row.accessCount ?? 0))
}

export function recallFreshness(lastRecalledAt: string | undefined, now: Date): number {
  if (lastRecalledAt === undefined || lastRecalledAt === "") return 0
  if (!Number.isFinite(Date.parse(lastRecalledAt))) return 0
  return Math.pow(0.5, daysSince(lastRecalledAt, now) / RECALL_FRESHNESS_HALF_LIFE_DAYS)
}

export function activation(row: DecayInput, now: Date): number {
  const access = Math.max(0, row.accessCount ?? 0)
  if (access === 0) return 1
  const freshness = recallFreshness(row.lastRecalledAt, now)
  return 1 + ACCESS_ACTIVATION_WEIGHT * Math.log1p(access) * (0.2 + 0.8 * freshness)
}

export function turnReinforce(memory: { reinforce?(ids: readonly string[]): void } | undefined): (ids: readonly string[]) => void {
  const seen = new Set<string>()
  return (ids) => {
    const fresh = ids.filter((id) => !seen.has(id))
    if (fresh.length === 0) return
    for (const id of fresh) seen.add(id)
    memory?.reinforce?.(fresh)
  }
}

export function reinforceMemory(db: DatabaseSync, ids: readonly string[], now: Date = new Date()): number {
  const unique = [...new Set(ids.filter((id) => typeof id === "string" && id !== ""))].slice(0, MAX_REINFORCE_IDS)
  if (unique.length === 0) return 0
  let touched = 0
  try {
    const statement = db.prepare(
      "UPDATE memories SET access_count = COALESCE(access_count, 0) + ?, last_recalled_at = ? " +
        "WHERE id = ? AND superseded_by IS NULL",
    )
    for (const id of unique) {
      const result = statement.run(REINFORCE_ACCESS_STEP, now.toISOString(), id)
      touched += Number(result.changes ?? 0)
    }
  } catch {
    return touched
  }
  return touched
}
