import { isTerminalFocusState } from "../kernel/focus/rules.ts"
import type { FocusItem, FocusState } from "../kernel/focus/types.ts"
import {
  DEFAULT_MAX_WATCHDOG_RENEWALS,
  canRenewWatchdog,
  focusWatchdogDueAt,
  isFocusWatchdogDue,
  nextWatchdogAt,
} from "../kernel/focus/watchdog.ts"
import { deleteMeta, readMeta, writeMeta } from "./db.ts"
import { getFocus, unsettledFocus } from "./focus-read.ts"
import { findOpenQuestionOnFocus } from "./questions.ts"
import { updateFocusWatchdogRow, type MemoryDb } from "./store-focus.ts"

export const FOCUS_WATCHDOG_NOTE_MAX = 200

export const TRANSIENT_RETRY_KEY_PREFIX = "transientRetry:"

export interface ExtendHeartbeatInput {
  id: string
  extendMinutes: number
  note?: string
  maxRenewals?: number
  now?: Date
}

export type ExtendHeartbeatResult =
  | { ok: true; item: FocusItem; renewals: number; remaining: number; nextCheckAt: string }
  | { ok: false; reason: "not-found" | "settled" }
  | { ok: false; reason: "exhausted"; item: FocusItem; renewals: number; maxRenewals: number }

export function extendFocusHeartbeat(db: MemoryDb, input: ExtendHeartbeatInput): ExtendHeartbeatResult {
  const item = getFocus(db, input.id)
  if (item === undefined) return { ok: false, reason: "not-found" }
  if (isTerminalFocusState(item.state)) return { ok: false, reason: "settled" }
  const maxRenewals = watchdogCap(input.maxRenewals)
  const renewals = item.watchdogRenewals ?? 0
  if (!canRenewWatchdog(item, maxRenewals)) {
    return { ok: false, reason: "exhausted", item, renewals, maxRenewals }
  }
  const now = input.now ?? new Date()
  const nextCheckAt = nextWatchdogAt(now, input.extendMinutes)
  updateFocusWatchdogRow(db, {
    id: item.id,
    renewals: renewals + 1,
    nextCheckAt,
    note: watchdogNote(input.note),
  })
  return {
    ok: true,
    item: getFocus(db, item.id) ?? item,
    renewals: renewals + 1,
    remaining: Math.max(0, maxRenewals - renewals - 1),
    nextCheckAt,
  }
}

export function resetFocusWatchdog(db: MemoryDb, id: string): FocusItem | undefined {
  const item = getFocus(db, id)
  if (item === undefined) return undefined
  updateFocusWatchdogRow(db, { id, renewals: 0, nextCheckAt: null, note: null })
  return getFocus(db, id)
}

export interface DueWatchdogOptions {
  now?: Date
  watchdogMinutes: number
  hasOpenUserQuestion?: boolean | ((focusId: string) => boolean)
}

export function listDueWatchdogFocus(db: MemoryDb, opts: DueWatchdogOptions): FocusItem[] {
  const nowMs = (opts.now ?? new Date()).getTime()
  const askOpen = (focusId: string): boolean => {
    if (typeof opts.hasOpenUserQuestion === "function") return opts.hasOpenUserQuestion(focusId)
    if (typeof opts.hasOpenUserQuestion === "boolean") return opts.hasOpenUserQuestion
    return findOpenQuestionOnFocus(db, focusId) !== undefined
  }
  const due = unsettledFocus(db).filter((item) =>
    isFocusWatchdogDue(item, {
      nowMs,
      watchdogMinutes: opts.watchdogMinutes,
      hasOpenUserQuestion: askOpen(item.id),
    }),
  )
  return due.sort(
    (a, b) =>
      focusWatchdogDueAt(a, opts.watchdogMinutes) - focusWatchdogDueAt(b, opts.watchdogMinutes) ||
      a.id.localeCompare(b.id),
  )
}

export function watchdogAdvanced(
  before: Pick<FocusItem, "state" | "stage" | "checkpoint">,
  state: FocusState,
  progress: { stage?: string | null; checkpoint?: string | null },
): boolean {
  return (
    before.state !== state ||
    (before.stage ?? "") !== appliedProgress(before.stage, progress.stage) ||
    (before.checkpoint ?? "") !== appliedProgress(before.checkpoint, progress.checkpoint)
  )
}

function appliedProgress(existing: string | undefined, incoming: string | null | undefined): string {
  if (incoming === null || incoming === undefined || incoming === "") return existing ?? ""
  return incoming
}

function watchdogCap(value: number | undefined): number {
  if (value === undefined) return DEFAULT_MAX_WATCHDOG_RENEWALS
  if (!Number.isFinite(value)) return 0
  return Math.max(0, Math.trunc(value))
}

function watchdogNote(note: string | undefined): string | null {
  if (note === undefined) return null
  const trimmed = note.trim()
  return trimmed === "" ? null : trimmed.slice(0, FOCUS_WATCHDOG_NOTE_MAX)
}

function transientRetryKey(focusId: string): string {
  return `${TRANSIENT_RETRY_KEY_PREFIX}${focusId}`
}

export function readTransientRetries(db: MemoryDb, focusId: string): number {
  const raw = readMeta(db, transientRetryKey(focusId))
  const parsed = raw === undefined ? 0 : Number.parseInt(raw, 10)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0
}

export function bumpTransientRetries(db: MemoryDb, focusId: string): number {
  const next = readTransientRetries(db, focusId) + 1
  writeMeta(db, transientRetryKey(focusId), String(next))
  return next
}

export function clearTransientRetries(db: MemoryDb, focusId: string): void {
  deleteMeta(db, transientRetryKey(focusId))
}
