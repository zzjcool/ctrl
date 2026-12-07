import { DREAM_IDLE_MS } from "../settings/defaults.ts"

export const DREAM_STALE_RUN_MS = 3 * 60 * 60_000

export interface DreamGateOptions {
  lastActivity?: () => number | undefined
  idleMs?: number | (() => number)
  lastDreamAt?: () => string | undefined
  maxIdleWaitMs?: number
  now?: () => number
}

export type DreamGate = "idle" | "stale"

export function dreamIdleMs(opts: DreamGateOptions): number {
  const raw = typeof opts.idleMs === "function" ? opts.idleMs() : opts.idleMs
  return typeof raw === "number" && Number.isFinite(raw) ? raw : DREAM_IDLE_MS
}

export function dreamStaleWaitMs(opts: DreamGateOptions): number {
  const idleMs = dreamIdleMs(opts)
  const floor = idleMs > 0 ? idleMs * 2 : DREAM_STALE_RUN_MS
  const raw = opts.maxIdleWaitMs
  const wanted = typeof raw === "number" && Number.isFinite(raw) && raw > 0 ? raw : DREAM_STALE_RUN_MS
  return Math.max(wanted, floor)
}

export function dreamGate(opts: DreamGateOptions): DreamGate | undefined {
  const idleMs = dreamIdleMs(opts)
  if (!(idleMs > 0)) return undefined
  const now = opts.now?.() ?? Date.now()
  const last = opts.lastActivity?.()
  if (last !== undefined && Number.isFinite(last) && now - last >= idleMs) return "idle"
  const at = Date.parse(opts.lastDreamAt?.() ?? "")
  if (!Number.isFinite(at)) return undefined
  return now - at >= dreamStaleWaitMs(opts) ? "stale" : undefined
}

export function dreamStaleNote(opts: DreamGateOptions): string {
  const minutes = Math.round(dreamStaleWaitMs(opts) / 60_000)
  return `dream: the last run is over ${minutes} minute(s) old, so this round skips the idle window`
}
