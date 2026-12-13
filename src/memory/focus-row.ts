import type { BlockedRef, FocusEvidence, FocusProgressRow, FocusState } from "./focus-types.ts"
import {
  focusHasColumn,
  insertFocusRow as insertFocusRowIn,
  updateFocusRow as updateFocusRowIn,
  type FocusWatchdogPatch,
  type MemoryDb,
} from "./store-focus.ts"

export interface FocusRowInput {
  id: string
  text: string
  title: string | null
  state: FocusState
  stamp: string
  source: string
  seq: number | null
  evidence: string | null
  accept: string | null
  checks: string | null
  why: string | null
  reason: string | null
  blockedBy: string | null
  parent: string | null
  key: string | null
  dispatchKind: string | null
  repo: string | null
  parentProposalId: string | null
  kind: string | null
  schedule: string | null
  progress?: FocusProgressRow
  releaseKey?: boolean
  deliveredAt?: string | null
  ackedAt?: string | null
  noticeSeq?: number | null
  noticeSummary?: string | null
  watchdog?: FocusWatchdogPatch
}

const PROGRESS_COLUMNS = ["plan", "stage", "checkpoint"]

export const FOCUS_ADDED_COLUMNS = [
  "evidence",
  "accept",
  "checks",
  "why",
  "reason",
  "blocked_by",
  "parent",
  "dispatch_kind",
  "repo",
  "kind",
  "schedule",
  "parent_proposal_id",
  "key",
  "title",
  ...PROGRESS_COLUMNS,
]

function progressValues(progress: FocusProgressRow | undefined): Array<string | null> {
  return PROGRESS_COLUMNS.map((name) => progress?.[name as keyof FocusProgressRow] ?? null)
}

export function blockedByJson(refs: BlockedRef[]): string | null {
  if (refs.length === 0) return null
  return JSON.stringify(refs.map(publicRef))
}

export function publicRef(ref: BlockedRef): unknown {
  if (ref.kind !== "condition") return ref
  return {
    kind: "condition",
    check: ref.check,
    target: ref.target,
    ...(ref.expect === undefined ? {} : { expect: ref.expect }),
  }
}

export function evidenceJson(evidence: FocusEvidence[]): string | null {
  return evidence.length === 0 ? null : JSON.stringify(evidence)
}

export function insertFocusRow(db: MemoryDb, row: FocusRowInput): void {
  insertFocusRowIn(db, { ...row, progress: progressValues(row.progress) })
}

export function updateFocusRow(db: MemoryDb, row: FocusRowInput): void {
  updateFocusRowIn(db, { ...row, progress: progressValues(row.progress) })
}

export function isDuplicateFocusKey(error: unknown): boolean {
  const message = error instanceof Error ? error.message : ""
  if (!message.includes("UNIQUE constraint failed")) return false
  return message.includes("focus_key") || message.includes("focus.key")
}

export function hasParentProposalColumn(db: MemoryDb): boolean {
  try {
    return focusHasColumn(db, "parent_proposal_id")
  } catch {
    return false
  }
}
