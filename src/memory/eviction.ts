import { isActiveState, isProtectedMemory } from "./domain.ts"

export const EVICTION_BASE_DAYS = 30

export const EVICTION_BASE_DAYS_ENV = "CTRL_MEMORY_EVICTION_DAYS"

export const EVICTION_MAX_BASE_DAYS = 3_650

export const EVICTION_DAY_MS = 86_400_000

export const EVICTION_IMPORTANCE_FLOOR = 0.5

export interface EvictionRow {
  id: string
  kind: string
  state: string
  importance: number
  pinned: boolean
  createdAt: string
  lastRecalledAt?: string
}

export interface EvictionCandidate {
  id: string
  kind: string
  importance: number
  idleDays: number
  thresholdDays: number
}

export function evictionBaseDays(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env[EVICTION_BASE_DAYS_ENV]
  if (raw === undefined) return EVICTION_BASE_DAYS
  const text = raw.trim()
  if (text === "") return EVICTION_BASE_DAYS
  const parsed = Number(text)
  if (!Number.isFinite(parsed)) return EVICTION_BASE_DAYS
  return Math.max(0, Math.min(parsed, EVICTION_MAX_BASE_DAYS))
}

export function evictionThresholdDays(importance: number, baseDays: number): number {
  const weight = EVICTION_IMPORTANCE_FLOOR + Math.max(0, Math.min(1, importance))
  return baseDays * weight
}

export function memoryIdleDays(row: Pick<EvictionRow, "createdAt" | "lastRecalledAt">, now: Date): number | undefined {
  const stamp = row.lastRecalledAt ?? row.createdAt
  const at = Date.parse(stamp)
  if (!Number.isFinite(at)) return undefined
  return (now.getTime() - at) / EVICTION_DAY_MS
}

export function isEvictionProtected(row: Pick<EvictionRow, "pinned" | "importance" | "kind">): boolean {
  return isProtectedMemory(row)
}

export function evictionCandidateOf(row: EvictionRow, now: Date, baseDays: number): EvictionCandidate | undefined {
  if (!(baseDays > 0)) return undefined
  if (!isActiveState(row.state)) return undefined
  if (isEvictionProtected(row)) return undefined
  const idleDays = memoryIdleDays(row, now)
  if (idleDays === undefined) return undefined
  const thresholdDays = evictionThresholdDays(row.importance, baseDays)
  if (!(idleDays > thresholdDays)) return undefined
  return { id: row.id, kind: row.kind, importance: row.importance, idleDays, thresholdDays }
}

export function selectEvictionCandidates(
  rows: readonly EvictionRow[],
  now: Date,
  baseDays: number,
): EvictionCandidate[] {
  const out: EvictionCandidate[] = []
  for (const row of rows) {
    const candidate = evictionCandidateOf(row, now, baseDays)
    if (candidate !== undefined) out.push(candidate)
  }
  return out.sort((left, right) => right.idleDays - left.idleDays || left.id.localeCompare(right.id))
}
