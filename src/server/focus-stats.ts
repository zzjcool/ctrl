import { actorFocusViewState, resolveActorFocusState } from "../kernel/focus/actor-state.ts"
import { cleanFocusField } from "../kernel/focus/state.ts"
import { focusViewUsage } from "../focus/usage-accounting.ts"
import { getArchivedFocus } from "../memory/focus-archive.ts"
import { actorHasHumanWait, getActorFocus, isActorFocus } from "../memory/focus-actor-ledger.ts"
import { getFocus } from "../memory/focus-read.ts"
import type { MemoryDb } from "../memory/store-sqlite.ts"
import type { FocusActorUsage } from "../ports/focus-actor.ts"
import type { FocusSpeedTracker } from "./token-speed.ts"

export interface FocusCardStats {
  tokens: number
  startedAt: string | null
  endedAt: string | null
  durationMs: number | null
  tps: number | null
}

interface FocusStatsUsage {
  totalTokens?: unknown
  promptTokens?: unknown
  completionTokens?: unknown
}

interface FocusStatsItemSource {
  state?: string
  createdAt?: string | null
  created_at?: unknown
  updatedAt?: string | null
  updated_at?: unknown
  deliveredAt?: string | null
  delivered_at?: unknown
  usage?: FocusStatsUsage | null
  tps?: number | null
}

interface FocusStatsSource {
  state?: string
  createdAt?: string | null
  created_at?: unknown
  startedAt?: string | null
  updatedAt?: string | null
  updated_at?: unknown
  deliveredAt?: string | null
  delivered_at?: unknown
  endedAt?: string | null
  usage?: FocusStatsUsage | null
  tps?: number | null
  nowMs?: number
  item?: FocusStatsItemSource
  focus?: FocusStatsItemSource
}

export interface FocusStatsView {
  id: string
  state: string
  actorState: string | null
  actorStatus: string | null
  stats: FocusCardStats
}

function tokenNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return Math.max(0, Math.trunc(value))
  if (typeof value === "bigint") return Math.max(0, Number(value))
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value.trim())
    if (Number.isFinite(parsed)) return Math.max(0, Math.trunc(parsed))
  }
  return undefined
}

function usageTokens(usage: FocusStatsUsage | null | undefined): number {
  if (usage === null || usage === undefined) return 0
  const total = tokenNumber(usage.totalTokens)
  if (total !== undefined) return total
  return (tokenNumber(usage.promptTokens) ?? 0) + (tokenNumber(usage.completionTokens) ?? 0)
}

function wallDuration(
  state: string,
  startedAt: string | null,
  endedAt: string | null,
  nowMs: number | undefined,
): number | null {
  if (startedAt === null) return null
  const startMs = Date.parse(startedAt)
  if (!Number.isFinite(startMs)) return null
  const terminal = state === "done" || state === "dropped" || state === "stopped" || state === "failed"
  if (terminal) {
    if (endedAt === null) return null
    const endMs = Date.parse(endedAt)
    return Number.isFinite(endMs) ? Math.max(0, Math.trunc(endMs - startMs)) : null
  }
  const at = typeof nowMs === "number" && Number.isFinite(nowMs) ? nowMs : Date.now()
  return Math.max(0, Math.trunc(at - startMs))
}

export function focusStatsOf(input: FocusStatsSource = {}): FocusCardStats {
  const item = input.item ?? input.focus ?? input
  const state = cleanFocusField(input.state ?? item.state) ?? "open"
  const createdAt =
    cleanFocusField(input.createdAt ?? input.created_at ?? input.startedAt ?? item.createdAt ?? item.created_at) ?? null
  const updatedAt = cleanFocusField(input.updatedAt ?? input.updated_at ?? item.updatedAt ?? item.updated_at) ?? null
  const deliveredAt =
    cleanFocusField(input.deliveredAt ?? input.delivered_at ?? item.deliveredAt ?? item.delivered_at) ?? null
  const terminal = state === "done" || state === "dropped" || state === "stopped" || state === "failed"
  const endedAt = terminal ? (deliveredAt ?? updatedAt ?? cleanFocusField(input.endedAt) ?? null) : null
  const rawTps = input.tps ?? item.tps
  const tps =
    state === "doing" && typeof rawTps === "number" && Number.isFinite(rawTps)
      ? Math.max(0, Math.round(rawTps))
      : null
  return {
    tokens: usageTokens(input.usage ?? item.usage),
    startedAt: createdAt,
    endedAt,
    durationMs: wallDuration(state, createdAt, endedAt, input.nowMs),
    tps,
  }
}

export function focusStatsView(
  db: MemoryDb,
  id: string,
  speed?: FocusSpeedTracker,
  liveUsage?: FocusActorUsage,
  nowMs?: number,
): FocusStatsView | undefined {
  const item = getFocus(db, id) ?? getArchivedFocus(db, id)
  if (item === undefined) return undefined
  const actor = isActorFocus(db, id) ? getActorFocus(db, id) : undefined
  let state: string = item.state
  let actorState: string | null = null
  if (actor !== undefined) {
    const effective = resolveActorFocusState(actor.actorState, actorHasHumanWait(db, id))
    state = actorFocusViewState(effective, actor.actorStatus)
    actorState = effective
  }
  const usage = focusViewUsage(db, id, liveUsage)
  const tps = state === "doing" ? (speed?.rateFor(id) ?? null) : null
  return {
    id,
    state,
    actorState,
    actorStatus: actor?.actorStatus ?? null,
    stats: focusStatsOf({
      state,
      createdAt: item.createdAt,
      updatedAt: item.updatedAt,
      deliveredAt: item.deliveredAt,
      usage,
      tps,
      nowMs,
    }),
  }
}
