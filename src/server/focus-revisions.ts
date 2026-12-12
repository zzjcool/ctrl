import { DEFAULT_MAX_RELAYS_PER_FOCUS } from "../kernel/focus/outcome.ts"
import type { FocusEvidence, FocusItem } from "../kernel/focus/types.ts"
import {
  clearFocusLease,
  getFocus,
  incrementFocusRelayCount,
  listFocusRevisions,
  listPendingFocusRevisions,
  markFocusRevisionsConsumed,
  requeueSteeredRevisionsForJob,
  transitionFocus,
} from "../memory/focus.ts"
import type { FocusRevision } from "../memory/focus.ts"
import type { MemoryDb } from "../memory/store-ask.ts"
import { oneLine } from "../shared/strings.ts"
import { bumpLoopMetric } from "../memory/metrics.ts"

export const REVISION_HOLD_SYSTEM_KIND = "revision-hold"

export const REVISION_HOLD_NOTE_MAX = 160

export function pendingRevisionsOf(db: MemoryDb, focusId: string): FocusRevision[] {
  return listPendingFocusRevisions(db, focusId)
}

export function deliveredRevisionsOf(db: MemoryDb, focusId: string, jobId: string): FocusRevision[] {
  return listFocusRevisions(db, focusId, { status: ["steered"] }).filter(
    (revision) => revision.deliveredJobId === jobId,
  )
}

export function consumeDeliveredRevisions(
  db: MemoryDb,
  focusId: string,
  jobId: string,
  now: Date = new Date(),
): number {
  const delivered = deliveredRevisionsOf(db, focusId, jobId)
  if (delivered.length === 0) return 0
  return markFocusRevisionsConsumed(
    db,
    focusId,
    delivered.map((revision) => revision.id),
    jobId,
    now,
  )
}

export function requeueDeliveredRevisions(db: MemoryDb, focusId: string, jobId: string): number {
  return requeueSteeredRevisionsForJob(db, focusId, jobId)
}

export interface RevisionHoldInput {
  db: MemoryDb
  focusId: string
  jobId: string
  jobSucceeded: boolean
  now?: Date
  maxRelays?: number
}

export interface RevisionHoldResult {
  item: FocusItem
  pending: number
  relay: number
  exhausted: boolean
  why: string
}

export function revisionHoldWhy(pending: number, maxRelays: number, detail: string): string {
  const tail = detail === "" ? "" : `：${detail}`
  return `自动接力已达上限（${maxRelays} 轮），还有 ${pending} 条修订没消化${tail}`
}

export function revisionHoldNote(pending: number): string {
  return `还有 ${pending} 条修订没消化，等你确认是否继续接力`
}

export function holdFocusForPendingRevisions(input: RevisionHoldInput): RevisionHoldResult | undefined {
  const { db, focusId, jobId } = input
  const pending = listPendingFocusRevisions(db, focusId)
  if (pending.length === 0) return undefined
  const current = getFocus(db, focusId)
  if (current === undefined) return undefined
  if (current.state === "done" || current.state === "dropped") return undefined
  const now = input.now ?? new Date()
  if (input.jobSucceeded) consumeDeliveredRevisions(db, focusId, jobId, now)
  else requeueDeliveredRevisions(db, focusId, jobId)
  const maxRelays = positive(input.maxRelays, DEFAULT_MAX_RELAYS_PER_FOCUS)
  const used = current.relayCount ?? 0
  const detail = oneLine(pending[0]?.text ?? "", REVISION_HOLD_NOTE_MAX)
  const evidence: FocusEvidence[] = [
    ...(current.evidence ?? []),
    { kind: "job", id: jobId },
    `还没消化的修订 ${pending.length} 条${detail === "" ? "" : `：${detail}`}`,
  ]
  if (used >= maxRelays) {
    bumpLoopMetric(db, "guardrailTrips")
    const why = revisionHoldWhy(pending.length, maxRelays, detail)
    const blocked = transitionFocus(db, {
      id: focusId,
      state: "blocked",
      why,
      blockedBy: [{ kind: "user", note: revisionHoldNote(pending.length) }],
      evidence,
      now,
      system: true,
      systemKind: REVISION_HOLD_SYSTEM_KIND,
      systemReason: `worker ${jobId} settled with ${pending.length} unconsumed revision(s) and the relay cap is spent`,
    })
    clearFocusLease(db, focusId)
    return { item: blocked, pending: pending.length, relay: used, exhausted: true, why }
  }
  const relay = incrementFocusRelayCount(db, focusId)
  clearFocusLease(db, focusId)
  const reopened = transitionFocus(db, {
    id: focusId,
    state: "open",
    blockedBy: [],
    clearWhy: true,
    evidence,
    now,
    system: true,
    systemKind: REVISION_HOLD_SYSTEM_KIND,
    systemReason: `worker ${jobId} settled with ${pending.length} unconsumed revision(s): the next dispatch carries them`,
  })
  return {
    item: reopened,
    pending: pending.length,
    relay,
    exhausted: false,
    why: `还有 ${pending.length} 条修订没消化，已经排到下一轮派单`,
  }
}

function positive(value: number | undefined, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return fallback
  return Math.trunc(value)
}
