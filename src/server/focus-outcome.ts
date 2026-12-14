import type { DatabaseSync } from "node:sqlite"
import { parseLegacyFocusOutcome } from "../kernel/focus/outcome.ts"
import type { LegacyFocusOutcome } from "../kernel/focus/outcome.ts"
import {
  NO_EXECUTABLE_CHECKS,
  REVIEW_ACCEPT_HINT,
  checksVerificationNote,
} from "../kernel/focus/checks.ts"
import type { BlockedRef } from "../kernel/focus/types.ts"
import { mergeEvidence } from "../kernel/focus/evidence.ts"
import { clearFocusLease, getFocus, hasAppliedEvidence, transitionFocus } from "../memory/focus.ts"
import type { FocusEvidence, FocusItem } from "../memory/focus.ts"
import { runGit } from "../jobs/repo-ledger.ts"
import { consumeDeliveredRevisions } from "./focus-revisions.ts"

export {
  FOCUS_OUTCOME_DETAIL_MAX,
  FOCUS_OUTCOME_TEMPLATE_DETAILS,
  LEGACY_FOCUS_OUTCOME_MARKER,
  LEGACY_FOCUS_OUTCOME_VALUES as FOCUS_OUTCOME_VALUES,
  clipOutcomeText,
  parseLegacyFocusOutcome,
  parseStructuredFocusOutcome,
} from "../kernel/focus/outcome.ts"
export type { LegacyFocusOutcome as FocusOutcome } from "../kernel/focus/outcome.ts"

export interface FocusOutcomeReading {
  outcome: LegacyFocusOutcome
  detail: string
}

export interface FocusOutcomeTarget {
  focusId: string
  jobId: string
  repo?: string
}

export const UNVERIFIED_DONE_NOTE = "unverified done"

export const COMMIT_PROOF_PATTERN = /\b[0-9a-f]{7,40}\b/giu

export const COMMIT_PROOF_LETTER = /[a-f]/iu

export const COMMIT_PROOF_REFS: readonly string[] = ["main", "master"]

export const COMMIT_PROOF_GIT_TIMEOUT_MS = 4_000

export function parseFocusOutcome(text: string): FocusOutcomeReading | undefined {
  const reading = parseLegacyFocusOutcome(text)
  if (reading === undefined) return undefined
  return { outcome: reading.outcome, detail: reading.detail }
}

export function commitProofOf(detail: string): string | undefined {
  for (const match of detail.matchAll(COMMIT_PROOF_PATTERN)) {
    const sha = match[0].toLowerCase()
    if (COMMIT_PROOF_LETTER.test(sha)) return sha
  }
  return undefined
}

export function commitInMain(repo: string | undefined, sha: string): boolean {
  const dir = repo === undefined ? "" : repo.trim()
  const commit = sha.trim()
  if (dir === "" || commit === "") return false
  return COMMIT_PROOF_REFS.some(
    (ref) => runGit(["merge-base", "--is-ancestor", commit, ref], dir, COMMIT_PROOF_GIT_TIMEOUT_MS).ok,
  )
}

export function applyFocusOutcome(
  db: DatabaseSync,
  target: FocusOutcomeTarget,
  reading: FocusOutcomeReading,
  now: Date = new Date(),
  onReview?: (notice: DoneReviewNotice) => void,
): FocusItem | undefined {
  const item = getFocus(db, target.focusId)
  if (item === undefined) return undefined
  if (item.state === "done" || item.state === "dropped") return undefined
  if (hasAppliedEvidence(item)) return item
  const detail = reading.detail
  const evidence: FocusEvidence[] = [...(item.evidence ?? []), { kind: "job", id: target.jobId }]
  if (detail !== "") evidence.push(detail)
  if (reading.outcome === "done") {
    consumeDeliveredRevisions(db, item.id, target.jobId, now)
    const settled = settleFocusDoneReport(db, { item, target, detail, evidence, now, onReview })
    if (settled.state === "done" || settled.state === "review") clearFocusLease(db, item.id)
    return settled
  }
  if (item.state === "blocked") {
    return transitionFocus(db, {
      id: item.id,
      evidence,
      source: "agent",
      now,
      system: true,
      systemKind: "worker-settle",
      systemReason: `worker ${target.jobId} reported an outcome on a parked focus`,
    })
  }
  if (reading.outcome === "dropped") {
    const reason = detail === "" ? `worker ${target.jobId} 报告做不了` : detail
    const dropped = transitionFocus(db, {
      id: item.id,
      state: "dropped",
      reason,
      evidence,
      source: "agent",
      now,
      system: true,
      systemKind: "worker-settle",
      systemReason: `worker ${target.jobId} reported dropped`,
    })
    clearFocusLease(db, item.id)
    return dropped
  }
  const text = partialText(item.text, detail)
  const reopened = transitionFocus(db, {
    id: item.id,
    state: "open",
    evidence,
    source: "agent",
    now,
    system: true,
    systemKind: "worker-settle",
    systemReason: `worker ${target.jobId} reported partial`,
    ...(text === item.text ? {} : { text }),
  })
  clearFocusLease(db, item.id)
  return reopened
}

export interface DoneSettlementInput {
  item: FocusItem
  target: FocusOutcomeTarget
  detail: string
  evidence: FocusEvidence[]
  now: Date
  commit?: string
  onReview?: (notice: DoneReviewNotice) => void
}

export interface DoneReviewNotice {
  focusId: string
  jobId: string
  title: string
  why: string
}

export function settleFocusDoneReport(db: DatabaseSync, input: DoneSettlementInput): FocusItem {
  const proof = input.commit ?? commitProofOf(input.detail)
  const merged = proof !== undefined && commitInMain(input.target.repo, proof)
  const parked = input.item.state === "blocked"
  if (!merged && parked) {
    return transitionFocus(db, {
      id: input.item.id,
      evidence: [...input.evidence, unverifiedDoneNote(input.detail)],
      source: "agent",
      now: input.now,
      system: true,
      systemKind: "worker-settle",
      systemReason: `worker ${input.target.jobId} reported an unverified done on a parked focus`,
    })
  }
  const evidence = proof !== undefined && merged ? [...input.evidence, `commit:${proof}`] : input.evidence
  return parkDoneForReview(db, input, evidence)
}

function parkDoneForReview(db: DatabaseSync, input: DoneSettlementInput, evidence: FocusEvidence[]): FocusItem {
  const checks = input.item.checks ?? []
  const missing = checks.length === 0
  const why = missing ? `${NO_EXECUTABLE_CHECKS}；${REVIEW_ACCEPT_HINT}` : checksVerificationNote(checks)
  const refs: BlockedRef[] = [
    { kind: "job", id: input.target.jobId },
    ...(missing ? [{ kind: "user" as const, note: why }] : []),
  ]
  const settled = transitionFocus(db, {
    id: input.item.id,
    state: "review",
    why,
    blockedBy: refs,
    evidence: mergeEvidence(input.item.evidence, evidence),
    source: "agent",
    now: input.now,
    system: true,
    systemKind: "worker-settle",
    systemReason: missing
      ? `worker ${input.target.jobId} reported done without executable accept checks`
      : `worker ${input.target.jobId} reported done and the accept checks decide`,
  })
  input.onReview?.({
    focusId: settled.id,
    jobId: input.target.jobId,
    title: settled.title ?? settled.text,
    why,
  })
  return settled
}

function unverifiedDoneNote(detail: string): string {
  return detail === "" ? UNVERIFIED_DONE_NOTE : `${UNVERIFIED_DONE_NOTE}: ${detail}`
}

function partialText(text: string, detail: string): string {
  if (detail === "") return text
  const missing = `（还差：${detail}）`
  return text.includes(missing) ? text : `${text}${missing}`
}
