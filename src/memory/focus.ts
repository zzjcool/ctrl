import {
  QUESTION_FOCUS_ACCEPT,
  QUESTION_FOCUS_TEXT_MAX,
  openQuestions,
  questionNote,
  setQuestionFocus,
} from "./questions.ts"
import type { Question } from "./questions.ts"
import { SETTLED_QUESTION_ANSWER, closeQuestionsForFocus, settleQuestionsForFocus } from "./questions.ts"
import { focusKeySlug } from "./focus-key.ts"
import { dispatchTicketTitle, questionTitle } from "./focus-title.ts"
import { blockedByJson, evidenceJson, insertFocusRow, isDuplicateFocusKey, updateFocusRow } from "./focus-row.ts"
import {
  clearFocusLeaseRow,
  incrementFocusRelayCountRow,
  listRearmableFocusRows,
  listUnsettledGoalRows,
  updateFocusLeaseRow,
  type MemoryDb,
} from "./store-focus.ts"
import { listJobRecords } from "../jobs/records.ts"
import { deriveState, hasJobOutput, hasSettledFrame, readJobMeta, updateJobMeta, type JobState } from "../jobs/store.ts"
import { withoutDelegatePreamble } from "../jobs/delegate-worktree.ts"
import { oneLine } from "../shared/strings.ts"
import { renderFocusPromptBlock } from "./focus-prompt.ts"
import { bumpLoopMetric } from "./metrics.ts"
import { nextScheduleAt } from "./schedule.ts"

export { BLOCKED_REF_KINDS, FOCUS_STATES, FocusError } from "./focus-types.ts"
export type { BlockedRef, EvidenceRef, EvidenceRefKind, FocusErrorCode, FocusEvidence, FocusProgress, FocusStage, FocusState, FocusWriteOutcome } from "./focus-types.ts"
import { FocusError } from "./focus-types.ts"
import type { BlockedRef, FocusEvidence, FocusProgress, FocusProgressInput, FocusProgressRow, FocusState, FocusWriteOutcome } from "./focus-types.ts"
import type { BlockedEvaluation, FocusItem, ResolvedRef } from "../kernel/focus/types.ts"
import type { FocusCheck } from "../kernel/focus/checks.ts"
import { deployGateProblem, doneReviewLanding, focusChecksJson, focusChecksRefusal, normalizeFocusChecks } from "../kernel/focus/checks.ts"
export type { BlockedEvaluation, FocusDispatchKind, FocusItem, FocusKind, ResolvedRef } from "../kernel/focus/types.ts"
export { FOCUS_DISPATCH_KINDS, FOCUS_KINDS } from "../kernel/focus/types.ts"
import {
  evaluateBlocked,
  hasAppliedEvidence,
  isDependencyMetFocusState,
  isSettledFocusState,
  isTerminalFocusState,
} from "../kernel/focus/rules.ts"
export type { SettledFocusState, TerminalFocusState } from "../kernel/focus/rules.ts"
export {
  AGENT_OWNED_FOCUS_STATES,
  DEPENDENCY_MET_FOCUS_STATES,
  PUMPABLE_FOCUS_STATES,
  SCHEDULABLE_FOCUS_STATES,
  SETTLED_FOCUS_STATES,
  TERMINAL_FOCUS_STATES,
  evaluateBlocked,
  evidenceText,
  hasAppliedEvidence,
  isAgentOwnedFocusState,
  isDependencyMetFocusState,
  isPumpableFocusState,
  isSchedulableFocusState,
  isSettledFocusState,
  isTerminalFocusState,
} from "../kernel/focus/rules.ts"
import { recordFocusStage, recordFocusState, resolveFocusProgress } from "./focus-progress.ts"
import { hasFocusField, inputDispatchKind, inputKind, mergeFocusChecks, scheduleText, scheduleValue } from "./focus-field.ts"
import {
  DEFAULT_FOCUS_STATE,
  FOCUS_REQUIREMENTS,
  MAX_FOCUS_TEXT,
  MAX_FOCUS_TITLE,
  cleanFocusField,
  isFocusDispatchKind,
  isFocusKind,
  isFocusState,
  isFocusSystemKind,
  isStale as kernelIsStale,
  isThinAirDone,
  mergeFocusField,
  normalizeFocusText,
  orderFocusForDisplay,
} from "../kernel/focus/state.ts"
import type { FocusRequiredField, FocusSyncOrigin } from "../kernel/focus/state.ts"
export {
  DEFAULT_FOCUS_LIMIT,
  DEFAULT_FOCUS_STATE,
  FOCUS_ORDER,
  FOCUS_REQUIREMENTS,
  FOCUS_SYSTEM_KINDS,
  MAX_FOCUS_LIMIT,
  MAX_FOCUS_TEXT,
  MAX_FOCUS_TITLE,
  PANEL_FOCUS_ACCEPT,
  STALE_MS,
  compareUnreadFocus,
  isFocusDispatchKind,
  isFocusKind,
  isFocusState,
  isFocusSystemKind,
  isFocusUnread,
  isThinAirDone,
  normalizeFocusText,
  orderFocusForDisplay,
} from "../kernel/focus/state.ts"
export type { FocusSyncOrigin, FocusSystemKind, GoalChildProgress, FocusRequiredField } from "../kernel/focus/state.ts"
import { mergeEvidence as mergeTicketEvidence, normalizeEvidence } from "../kernel/focus/evidence.ts"
export { FOCUS_EVIDENCE_MAX_CHARS, evidenceKey, normalizeEvidenceEntry } from "../kernel/focus/evidence.ts"
export { mergeEvidence as mergeTicketEvidence } from "../kernel/focus/evidence.ts"
import { mergeTicketRefs, normalizeBlockedRefs } from "../kernel/focus/graph.ts"
export { MAX_FOCUS_CYCLE_DEPTH, mergeTicketRefs, normalizeBlockedRefs } from "../kernel/focus/graph.ts"
import {
  DEFAULT_FOCUS_LEASE_MS,
  DEFAULT_MAX_LEASE_ATTEMPTS,
  TICKET_UNSTARTED_WHY,
  backfillTicketId,
  backfillTicketKey,
  blockedTicketTarget,
  deadDependencyNote,
  decisionTicketKey,
  focusLeaseExpired,
  focusLeaseUntil,
  jobRefPending,
  leaseExhaustedWhy,
  leaseReclaimDetail,
  reviewTicketLanding,
  ticketOutcome,
  ticketText,
} from "../kernel/focus/ticket.ts"
import type {
  DeadDependencySettlement,
  DispatchTicketSource,
  JobRefReading,
  TicketExitFacts,
  TicketReconcileChange,
} from "../kernel/focus/ticket.ts"
export {
  ANSWERED_DETAIL,
  BLOCKED_REF_MISSING,
  BLOCKED_REF_UNKNOWN,
  BLOCKED_WHY_NO_DEPS,
  BLOCKED_WHY_TAIL,
  DEAD_DEPENDENCY_TAIL,
  DEFAULT_FOCUS_LEASE_MS,
  DEFAULT_MAX_LEASE_ATTEMPTS,
  DISPATCH_TICKET_SOURCES,
  EXITED_WITHOUT_CODE_DETAIL,
  TICKET_RECONCILE_RULES,
  TICKET_TEXT_MAX,
  TICKET_UNSTARTED_WHY,
  backfillTicketId,
  backfillTicketKey,
  blockedTicketTarget,
  deadDependencyNote,
  decisionTicketKey,
  focusLeaseExpired,
  focusLeaseUntil,
  jobRefPending,
  leaseExhaustedWhy,
  reviewTicketLanding,
  ticketOutcome,
  ticketText,
} from "../kernel/focus/ticket.ts"
export type {
  BlockedTicketTarget,
  DeadDependencySettlement,
  DispatchTicketSource,
  JobRefOutcome,
  JobRefReading,
  TicketOutcome,
  TicketReconcileChange,
  TicketReconcileRule,
} from "../kernel/focus/ticket.ts"
import { DEFAULT_PROMPT_FOCUS_LIMIT, formatFocusLine as kernelFormatFocusLine } from "../kernel/focus/view.ts"
export { BLOCKED_WHY_LINE_MAX, DEFAULT_PROMPT_FOCUS_LIMIT, WAITING_QUESTION_MAX } from "../kernel/focus/view.ts"
export { UNSETTLED_FOCUS_SQL } from "./store-focus.ts"
import {
  appendFocusRevision,
  listFocusRevisions,
  markFocusRevisionsConsumed,
  recordFocusOrigins,
  requeueSteeredRevisionsForJob,
} from "./focus-ledger.ts"
export {
  FOCUS_REVISION_KINDS,
  FOCUS_REVISION_STATUSES,
  MAX_FOCUS_REVISION_TEXT,
  appendFocusRevision,
  focusLoopTotals,
  focusRevisionIndex,
  isFocusRevisionKind,
  isFocusRevisionStatus,
  listFocusIdsByOriginSeq,
  listFocusOrigins,
  listFocusRevisions,
  listPendingFocusRevisions,
  markFocusRevisionsConsumed,
  markFocusRevisionSteered,
  recordFocusOrigins,
  requeueSteeredRevisionsForJob,
} from "./focus-ledger.ts"
export type { FocusRevision, FocusRevisionKind, FocusRevisionStatus } from "./focus-ledger.ts"
export type { FocusLoopTotals } from "./focus-ledger.ts"
import { focusChildren, focusFromRow } from "./focus-from-row.ts"
export { focusChildren, focusFromRow } from "./focus-from-row.ts"
import { jobDeclaredDone, readJobRef } from "./focus-job-ref.ts"
export { readJobRef } from "./focus-job-ref.ts"
import { noteOrphanResume, orphanResumeFacts, orphanSessionResumable, withoutJobRef } from "./focus-orphan-resume.ts"
import {
  getFocus,
  goalChildProgress,
  goalChildStates,
  listFocus,
  listSchedulableFocus,
  openFocusCount,
  refSource,
  unsettledFocus,
} from "./focus-read.ts"
export {
  getFocus,
  goalChildProgress,
  goalChildStates,
  listFocus,
  listSchedulableFocus,
  openFocusCount,
} from "./focus-read.ts"
export type { ListFocusOptions, RefContext, RefSource } from "./focus-read.ts"
import type { ListFocusOptions, RefContext, RefSource } from "./focus-read.ts"
export {
  ackAllFocus,
  ackFocus,
  listUnreadFocus,
  markFocusDelivered,
  unreadFocusCount,
} from "./focus-delivery.ts"
export type { MarkFocusDeliveredInput } from "./focus-delivery.ts"
import { resolveRef } from "./focus-resolve.ts"
export { resolveRef } from "./focus-resolve.ts"
import { assertFocusParent, assertNoFocusCycle, focusCycle } from "./focus-graph.ts"
export { focusCycle } from "./focus-graph.ts"
import { focusFieldDiff } from "./focus-diff.ts"
import { clearFocusExhausted, noteFocusExhausted } from "./focus-exhausted.ts"
export { clearFocusExhausted, noteFocusExhausted } from "./focus-exhausted.ts"
import { blockedTicketWhy, blockedWhyNote } from "./focus-blocked-why.ts"
export { blockedWhyNote } from "./focus-blocked-why.ts"
import { clearTransientRetries, watchdogAdvanced } from "./focus-watchdog.ts"
export { bumpTransientRetries, clearTransientRetries, extendFocusHeartbeat, listDueWatchdogFocus, readTransientRetries, resetFocusWatchdog } from "./focus-watchdog.ts"
export type { DueWatchdogOptions, ExtendHeartbeatInput, ExtendHeartbeatResult } from "./focus-watchdog.ts"
import { newFocusId } from "./focus-ids.ts"
export { newFocusId, newFocusRevisionId } from "./focus-ids.ts"

export const GOAL_SETTLED_REASON = "all child tasks settled"

export const SCHEDULE_REARM_REASON = "schedule re-arm"

export const SCHEDULE_SIGNAL_NAME = "schedule"

export const GOAL_CHILD_DROPPED_WHY = "所有子任务已放弃"

export const GOAL_CHILD_DROPPED_NOTE = "all child tasks dropped"

export const REVIEW_VERIFY_NOTE = "worker 没给出 FOCUS_OUTCOME 结案声明，等你核实是否真正完成"

export interface ListFocusForPromptOptions {
  limit?: number
  now?: Date
}

export interface UpsertFocusInput extends FocusProgressInput {
  id?: string
  text?: string
  title?: string
  skipTitleCheck?: boolean
  key?: string
  state?: string
  evidence?: FocusEvidence[]
  accept?: string
  checks?: FocusCheck[]
  why?: string
  reason?: string
  originSeqs?: number[]
  overwriteText?: boolean

  parent?: string

  parentProposalId?: string

  blockedBy?: BlockedRef[]

  clearBlockedBy?: boolean

  clearWhy?: boolean

  source?: string
  seq?: number

  dispatchKind?: string

  kind?: string

  schedule?: string

  clearSchedule?: boolean

  repo?: string

  agentHome?: string

  now?: Date
}

export interface OpenTicketInput {
  task: string
  source: DispatchTicketSource
  title?: string
  id?: string
  key?: string
  now?: Date
}

export function openDispatchTicket(db: MemoryDb, input: OpenTicketInput): FocusItem {
  const now = input.now ?? new Date()
  return upsertFocus(db, {
    id: input.id ?? newFocusId(now),
    text: ticketText(input.task) || "派单",
    title: dispatchTicketTitle(input.task, input.title),
    state: "doing",
    source: input.source,
    ...(input.key === undefined ? {} : { key: input.key }),
    now,
  })
}

export interface AttachTicketInput {
  focusId: string
  jobId: string
  now?: Date
  leaseMs?: number
}

export function attachTicketJob(db: MemoryDb, input: AttachTicketInput): FocusItem | undefined {
  const item = getFocus(db, input.focusId)
  if (item === undefined) return undefined
  if (item.state !== "doing") return item
  const attached = upsertFocus(db, {
    id: item.id,
    evidence: mergeTicketEvidence(item.evidence, [{ kind: "job", id: input.jobId }]),
    blockedBy: mergeTicketRefs(item.blockedBy, [{ kind: "job", id: input.jobId }]),
    ...(input.now === undefined ? {} : { now: input.now }),
  })
  const now = input.now ?? new Date()
  const fresh = item.leaseUntil === undefined
  writeFocusLease(db, {
    id: attached.id,
    jobId: input.jobId,
    now,
    leaseMs: input.leaseMs,
    attempt: fresh ? (item.leaseAttempt ?? 0) + 1 : item.leaseAttempt ?? 0,
  })
  return getFocus(db, attached.id)
}

export interface ClaimTicketInput {
  focusId: string
  now?: Date
  leaseMs?: number
}

export function claimTicketForDispatch(db: MemoryDb, input: ClaimTicketInput): FocusItem | undefined {
  const item = getFocus(db, input.focusId)
  if (item === undefined) return undefined
  if (item.state === "done" || item.state === "dropped" || item.state === "doing") return item
  const now = input.now ?? new Date()
  const claimed = transitionFocus(db, {
    id: item.id,
    state: "doing",
    now,
    system: true,
    systemKind: "dispatch-claim",
    systemReason: `dispatch claimed focus ${item.id}`,
  })
  writeFocusLease(db, {
    id: claimed.id,
    jobId: null,
    now,
    leaseMs: input.leaseMs,
    attempt: (item.leaseAttempt ?? 0) + 1,
  })
  return getFocus(db, claimed.id)
}

export function writeFocusLease(
  db: MemoryDb,
  input: { id: string; jobId: string | null; now: Date; leaseMs?: number; attempt: number },
): void {
  updateFocusLeaseRow(db, {
    id: input.id,
    jobId: input.jobId,
    until: focusLeaseUntil(input.now, input.leaseMs ?? DEFAULT_FOCUS_LEASE_MS),
    attempt: input.attempt,
  })
}

export function releaseTicketClaim(
  db: MemoryDb,
  input: { focusId: string; previous: string },
): FocusItem | undefined {
  const item = getFocus(db, input.focusId)
  if (item === undefined) return undefined
  if (item.state !== "doing") return item
  const released = upsertFocus(db, { id: item.id, state: input.previous })
  dropFocusLease(db, item.id, item.leaseJobId)
  return getFocus(db, released.id)
}

export function dropFocusLease(db: MemoryDb, focusId: string, jobId?: string): void {
  if (jobId !== undefined) requeueSteeredRevisionsForJob(db, focusId, jobId)
  clearFocusLeaseRow(db, focusId)
}

export function renewFocusLease(
  db: MemoryDb,
  focusId: string,
  jobId: string,
  leaseMs: number = DEFAULT_FOCUS_LEASE_MS,
  now: Date = new Date(),
): FocusItem | undefined {
  const item = getFocus(db, focusId)
  if (item === undefined) return undefined
  if (item.state !== "doing") return item
  if (item.leaseJobId !== undefined && item.leaseJobId !== jobId) return item
  writeFocusLease(db, { id: item.id, jobId, now, leaseMs, attempt: item.leaseAttempt ?? 0 })
  return getFocus(db, item.id)
}

export function clearFocusLease(db: MemoryDb, focusId: string): FocusItem | undefined {
  const item = getFocus(db, focusId)
  if (item === undefined) return undefined
  dropFocusLease(db, item.id, item.leaseJobId)
  return getFocus(db, item.id)
}

export function incrementFocusRelayCount(db: MemoryDb, focusId: string): number {
  return incrementFocusRelayCountRow(db, focusId)
}

export interface TicketExit extends TicketExitFacts {
  focusId: string
  summary?: string
  now?: Date
}

export function closeTicketUnstarted(db: MemoryDb, input: { focusId: string; why?: string; now?: Date }): FocusItem | undefined {
  const item = getFocus(db, input.focusId)
  if (item === undefined) return undefined
  if (item.state !== "doing") return undefined
  const why = input.why ?? TICKET_UNSTARTED_WHY
  const blocked = upsertFocus(db, {
    id: item.id,
    state: "blocked",
    why: item.why === undefined || item.why.includes(why) ? why : `${why}；${item.why}`,
    ...(input.now === undefined ? {} : { now: input.now }),
  })
  dropFocusLease(db, item.id, item.leaseJobId)
  return blocked
}

export function settleDispatchTicket(db: MemoryDb, input: TicketExit): FocusItem | undefined {
  const item = getFocus(db, input.focusId)
  if (item === undefined) return undefined
  if (item.state !== "doing") return undefined
  const outcome = ticketOutcome(input)
  if (outcome === undefined) return undefined
  if (outcome.state !== "done" && hasAppliedEvidence(item)) return undefined
  if (outcome.state !== "blocked" && hasRunningSibling(db, item.id, input.jobId)) return undefined
  const resumed = outcome.state === "open"
  const evidence = mergeTicketEvidence(item.evidence, [
    { kind: "job", id: input.jobId },
    ...(outcome.detail === "" ? [] : [outcome.detail]),
    ...(input.summary === undefined || input.summary.trim() === "" ? [] : [input.summary.trim()]),
  ])
  let why = outcome.state === "done" ? undefined : item.why === undefined || item.why.includes(outcome.why) ? outcome.why : `${outcome.why}；${item.why}`
  const review = outcome.state === "done" ? doneReviewLanding(item.checks ?? []) : undefined
  if (review !== undefined) why = review.why
  const now = input.now ?? new Date()
  const settled = transitionFocus(db, {
    id: item.id,
    state: review === undefined ? outcome.state : "review",
    evidence,
    ...(review !== undefined ? { blockedBy: reviewTicketRefs(item, input.jobId, review.why) } : {}),
    ...(outcome.state === "review" ? { blockedBy: reviewTicketRefs(item, input.jobId) } : {}),
    ...(resumed ? { blockedBy: withoutJobRef(item.blockedBy ?? [], input.jobId), clearWhy: true } : {}),
    ...(why === undefined ? {} : { why }),
    now,
    system: true,
    systemKind: resumed ? "orphan-resume" : "worker-settle",
    systemReason: `dispatch ticket settled by job ${input.jobId}`,
  })
  if (resumed) noteOrphanResume(db, item.id)
  if (settled.state === "done") {
    const steered = listFocusRevisions(db, item.id, { status: ["steered"] })
      .filter((revision) => revision.deliveredJobId === input.jobId)
      .map((revision) => revision.id)
    if (steered.length > 0) markFocusRevisionsConsumed(db, item.id, steered, input.jobId, now)
  } else {
    requeueSteeredRevisionsForJob(db, item.id, input.jobId)
  }
  dropFocusLease(db, item.id, item.leaseJobId)
  return settled
}

function hasRunningSibling(db: MemoryDb, focusId: string, jobId: string): boolean {
  try {
    return listJobRecords(db, { state: "running", focusId }).some((job) => job.id !== jobId)
  } catch {
    return false
  }
}

function reviewTicketRefs(item: FocusItem, jobId: string, note: string = REVIEW_VERIFY_NOTE): BlockedRef[] {
  return mergeTicketRefs(item.blockedBy ?? [], [
    { kind: "job", id: jobId },
    { kind: "user", note },
  ])
}

export function settleTicketIfExited(db: MemoryDb, input: { agentHome: string; focusId: string; jobId: string; now?: Date }): FocusItem | undefined {
  const meta = readJobMeta(input.agentHome, input.jobId)
  if (meta === undefined) return undefined
  if (typeof meta.exitedAt !== "string" || meta.exitedAt === "") return undefined
  const orphaned = meta.orphaned === true
  return settleDispatchTicket(db, {
    focusId: input.focusId,
    jobId: input.jobId,
    state: deriveState(meta),
    code: meta.code ?? null,
    signal: meta.signal ?? null,
    hasOutput: hasJobOutput(input.agentHome, input.jobId),
    orphaned,
    ...(typeof meta.orphanReason === "string" ? { orphanReason: meta.orphanReason } : {}),
    ...orphanResumeFacts({ db, agentHome: input.agentHome, focusId: input.focusId, jobId: input.jobId, orphaned }),
    declaredOutcome: jobDeclaredDone(input.agentHome, input.jobId),
    ...(input.now === undefined ? {} : { now: input.now }),
  })
}

export interface BackfillJob {
  id: string
  task: string
  state: JobState
  focusId?: string
}

export interface BackfillResult {
  id: string
  jobId: string
}

export function backfillDispatchTickets(input: {
  db: MemoryDb
  agentHome: string
  jobs: BackfillJob[]
  now?: Date
}): BackfillResult[] {
  const { db, agentHome } = input
  const done: BackfillResult[] = []
  for (const job of input.jobs) {
    if (job.state !== "running") continue
    const declared = typeof job.focusId === "string" ? job.focusId.trim() : ""
    if (declared !== "" && getFocus(db, declared) !== undefined) continue
    const id = backfillTicketId(job.id)
    if (getFocus(db, id) !== undefined) continue
    const ticket = openDispatchTicket(db, {
      task: withoutDelegatePreamble(job.task, readJobMeta(agentHome, job.id)),
      source: "backfill",
      id,
      key: backfillTicketKey(job.id),
      ...(input.now === undefined ? {} : { now: input.now }),
    })
    attachTicketJob(db, { focusId: ticket.id, jobId: job.id })
    updateJobMeta(agentHome, job.id, { focusId: ticket.id })
    done.push({ id: ticket.id, jobId: job.id })
  }
  return done
}

export function isStale(item: FocusItem, now: Date = new Date()): boolean {
  return kernelIsStale(item, now)
}

export function settleDeadDependencies(source: RefSource, now: Date = new Date()): DeadDependencySettlement[] {
  const { db, agentHome } = refSource(source)
  if (agentHome === undefined) return []
  const settled: DeadDependencySettlement[] = []
  for (const item of unsettledFocus(db)) {
    if (isTerminalFocusState(item.state)) continue
    if (item.state === "doing") continue
    const declared = item.blockedBy ?? []
    if (declared.length === 0) continue
    const dead: ResolvedRef[] = []
    const remaining: BlockedRef[] = []
    for (const ref of declared) {
      if (ref.kind !== "job") {
        remaining.push(ref)
        continue
      }
      const reading = readJobRef(agentHome, ref.id)
      const kept =
        reading.outcome === "succeeded" ||
        jobRefPending(reading.outcome) ||
        (reading.outcome === "orphaned" && orphanSessionResumable(agentHome, ref.id))
      if (kept) {
        remaining.push(ref)
        continue
      }
      dead.push({ kind: "job", id: ref.id, met: false, detail: reading.detail })
    }
    if (dead.length === 0) continue
    const note = deadDependencyNote(dead)
    const why = item.why === undefined || item.why.includes(note) ? note : `${note}；${item.why}`
    const evidence = mergeTicketEvidence(
      item.evidence,
      dead.map((ref) => ({ kind: "job" as const, id: ref.id })),
    )
    transitionFocus(db, {
      id: item.id,
      state: "blocked",
      why,
      blockedBy: remaining,
      evidence,
      now,
      system: true,
      systemKind: "worker-settle",
      systemReason: `dead job dependencies: ${dead.map((ref) => ref.id).join(", ")}`,
    })
    settled.push({ id: item.id, state: "blocked", refs: dead, remaining })
  }
  return settled
}

export interface TicketReconcileResult {
  changed: TicketReconcileChange[]
  whyFilled: number
}

export interface TicketReconcileInput {
  db: MemoryDb
  agentHome: string
  now?: Date
  maxLeaseAttempts?: number
  isJobAlive?: (jobId: string) => boolean
}

const RECONCILE_PASSES = 2

export function openQuestionTicket(db: MemoryDb, question: Question, now: Date = new Date()): FocusItem | undefined {
  try {
    return upsertFocus(db, {
      text: questionFocusText(question.text),
      title: questionTitle(question.text),
      kind: "decision",
      accept: QUESTION_FOCUS_ACCEPT,
      state: "blocked",
      blockedBy: [{ kind: "user", id: question.id, note: questionNote(question) }],
      key: question.key === undefined ? undefined : decisionTicketKey(question.key),
      source: "agent",
      now,
    })
  } catch {
    return undefined
  }
}

function questionFocusText(text: string): string {
  const flat = oneLine(text)
  return flat.length <= QUESTION_FOCUS_TEXT_MAX ? flat : `${flat.slice(0, QUESTION_FOCUS_TEXT_MAX - 1)}…`
}

export function adoptOrphanQuestionFocus(db: MemoryDb, now: Date = new Date()): string[] {
  const adopted: string[] = []
  for (const question of openQuestions(db)) {
    const focus = question.focusId === undefined ? undefined : getFocus(db, question.focusId)
    if (focus !== undefined && !isSettledFocusState(focus.state)) continue
    const opened = openQuestionTicket(db, question, now)
    if (opened === undefined) continue
    setQuestionFocus(db, question.id, opened.id)
    adopted.push(opened.id)
  }
  return adopted
}

export function reconcileTickets(input: TicketReconcileInput): TicketReconcileResult {
  const { db, agentHome } = input
  const now = input.now ?? new Date()
  const lease: LeaseReconcileContext = {
    maxLeaseAttempts: input.maxLeaseAttempts ?? DEFAULT_MAX_LEASE_ATTEMPTS,
    ...(input.isJobAlive === undefined ? {} : { isJobAlive: input.isJobAlive }),
  }
  adoptOrphanQuestionFocus(db, now)
  const source: RefContext = { db, agentHome }
  const changed: TicketReconcileChange[] = []
  let whyFilled = 0
  for (let pass = 0; pass < RECONCILE_PASSES; pass += 1) {
    let touched = 0
    for (const item of unsettledFocus(db)) {
      try {
        const settled = reconcileTicketRow(db, item, source, agentHome, now, lease)
        if (settled === undefined) continue
        touched += 1
        if (settled.whyFilled === true) whyFilled += 1
        changed.push(settled.change)
      } catch (error) {
        absorbDuplicateKey(item, error)
      }
    }
    changed.push(...rearmScheduledFocus(db, now))
    const goals = settleGoalFocus(db, now)
    changed.push(...goals)
    if (touched === 0 && goals.length === 0) break
  }
  return { changed, whyFilled }
}

function absorbDuplicateKey(item: FocusItem, error: unknown): void {
  if (!(error instanceof FocusError) || error.code !== "duplicate-key") throw error
  process.stderr.write(`ctrl: focus ${item.id} key=${item.key ?? "-"} could not reconcile: ${error.message}\n`)
}

function writeOrAbsorb(item: FocusItem, write: () => void): boolean {
  try {
    write()
    return true
  } catch (error) {
    absorbDuplicateKey(item, error)
    return false
  }
}

interface ReconciledRow {
  change: TicketReconcileChange
  whyFilled?: true
}

function reconcileTicketRow(
  db: MemoryDb,
  item: FocusItem,
  source: RefContext,
  agentHome: string,
  now: Date,
  lease: LeaseReconcileContext,
): ReconciledRow | undefined {
  if (item.state === "doing") {
    const settled = reconcileExitedTicket(db, agentHome, item, now)
    if (settled !== undefined) return { change: settled }
    const reclaimed = reconcileFocusLease(db, agentHome, item, now, lease)
    return reclaimed === undefined ? undefined : { change: reclaimed }
  }
  if (item.state === "review") return reconcileReviewTicket(db, item, source, now)
  if (item.state !== "blocked") return undefined
  const refs = item.blockedBy ?? []
  const resolved = refs.map((ref) => resolveRef(source, ref, now.getTime()))
  const jobs = refs.flatMap((ref) => (ref.kind === "job" ? [readJobRef(agentHome, ref.id)] : []))
  const target = blockedTicketTarget({ refs, resolved, jobs, kind: item.kind })
  if (target === "done") {
    const succeeded = jobs.filter((reading) => reading.outcome === "succeeded")
    const evidence = mergeTicketEvidence(item.evidence, [
      ...refs.filter((ref) => ref.kind === "job").map((ref) => ({ kind: "job" as const, id: ref.id })),
      ...succeeded.map(() => "exit=0"),
    ])
    if (!writeReconciledTicket(db, item, { state: "done", why: null, evidence }, now)) return undefined
    return { change: { id: item.id, rule: "dependencies-met", from: item.state, to: "done" } }
  }
  if (target === "open") {
    const evidence = mergeTicketEvidence(item.evidence, ["dependencies met"])
    if (!writeReconciledTicket(db, item, { state: "open", why: null, evidence }, now)) return undefined
    return { change: { id: item.id, rule: "dependencies-met", from: item.state, to: "open" } }
  }
  if (cleanFocusField(item.why) !== undefined) return undefined
  const note = blockedWhyNote(source, refs, now.getTime())
  if (!writeReconciledTicket(db, item, { state: "blocked", why: note, evidence: item.evidence ?? [] }, now)) {
    return undefined
  }
  return { change: { id: item.id, rule: "why-filled", from: "blocked", to: "blocked" }, whyFilled: true }
}

interface LeaseReconcileContext {
  maxLeaseAttempts: number
  isJobAlive?: (jobId: string) => boolean
}

function leaseJobLost(
  agentHome: string,
  jobId: string,
  isJobAlive: ((jobId: string) => boolean) | undefined,
): boolean {
  if (hasSettledFrame(agentHome, jobId)) return false
  const meta = readJobMeta(agentHome, jobId)
  if (meta !== undefined && ((typeof meta.settledAt === "string" && meta.settledAt !== "") || (typeof meta.exitedAt === "string" && meta.exitedAt !== ""))) {
    return false
  }
  if (isJobAlive !== undefined) return !isJobAlive(jobId)
  const reading = readJobRef(agentHome, jobId)
  return reading.outcome === "missing" || reading.outcome === "lost"
}

function reconcileFocusLease(
  db: MemoryDb,
  agentHome: string,
  item: FocusItem,
  now: Date,
  lease: LeaseReconcileContext,
): TicketReconcileChange | undefined {
  const expired = focusLeaseExpired(item.leaseUntil, now.getTime())
  const lost =
    item.leaseJobId === undefined ? false : leaseJobLost(agentHome, item.leaseJobId, lease.isJobAlive)
  if (!expired && !lost) return undefined
  const attempts = item.leaseAttempt ?? 0
  const detail = leaseReclaimDetail(lost)
  if (item.leaseJobId !== undefined) requeueSteeredRevisionsForJob(db, item.id, item.leaseJobId)
  clearFocusLeaseRow(db, item.id)
  bumpLoopMetric(db, "leaseReclaimed")
  if (attempts < lease.maxLeaseAttempts) {
    transitionFocus(db, {
      id: item.id,
      state: "open",
      evidence: mergeTicketEvidence(item.evidence, [detail]),
      clearWhy: true,
      now,
      system: true,
      systemKind: "lease-reclaim",
      systemReason: `focus lease reclaimed after ${attempts} attempt(s)`,
    })
    return { id: item.id, rule: "lease-expired", from: "doing", to: "open" }
  }
  transitionFocus(db, {
    id: item.id,
    state: "blocked",
    why: leaseExhaustedWhy(attempts),
    now,
    system: true,
    systemKind: "lease-reclaim",
    systemReason: `focus lease exhausted after ${attempts} attempt(s)`,
  })
  return { id: item.id, rule: "lease-exhausted", from: "doing", to: "blocked" }
}

function reconcileReviewTicket(db: MemoryDb, item: FocusItem, source: RefContext, now: Date): ReconciledRow | undefined {
  if ((item.checks?.length ?? 0) > 0) return undefined
  const refs = item.blockedBy ?? []
  const produced = hasAppliedEvidence(item)
  const resolved = refs.map((ref) => resolveRef(source, ref, now.getTime()))
  const landing = reviewTicketLanding({ refs, resolved, produced, hasEvidence: (item.evidence ?? []).length > 0 })
  if (landing === undefined) return undefined
  const evidence = mergeTicketEvidence(item.evidence, [produced ? "output landed" : "dependencies met"])
  if (!writeReconciledTicket(db, item, { state: landing.state, why: null, evidence }, now)) return undefined
  return { change: { id: item.id, rule: landing.rule, from: "review", to: landing.state } }
}

function rearmScheduledFocus(db: MemoryDb, now: Date): TicketReconcileChange[] {
  const rows = listRearmableFocusRows(db) as unknown[]
  const changes: TicketReconcileChange[] = []
  for (const raw of rows) {
    const item = focusFromRow(raw)
    const schedule = item.schedule
    if (schedule === undefined) continue
    const nextRunAt = nextScheduleAt(schedule, now.getTime())
    if (nextRunAt === undefined) continue
    const until = new Date(nextRunAt).toISOString()
    const armed = writeOrAbsorb(item, () =>
      transitionFocus(db, {
        id: item.id,
        state: "blocked",
        why: `定时重臂：下次 ${until}`,
        blockedBy: [{ kind: "signal", name: SCHEDULE_SIGNAL_NAME, until }],
        system: true,
        systemKind: "internal-migration",
        systemReason: SCHEDULE_REARM_REASON,
        now,
      }),
    )
    if (armed) changes.push({ id: item.id, rule: "schedule-rearm", from: "done", to: "blocked" })
  }
  return changes
}

function settleGoalFocus(db: MemoryDb, now: Date): TicketReconcileChange[] {
  const rows = listUnsettledGoalRows(db) as unknown[]
  const changes: TicketReconcileChange[] = []
  for (const raw of rows) {
    const goal = focusFromRow(raw)
    const states = goalChildStates(db, goal.id)
    if (states.length === 0) continue
    if (!states.every((state) => isSettledFocusState(state))) continue
    const done = states.filter((state) => state === "done").length
    if (done > 0) {
      const settled = writeOrAbsorb(goal, () =>
        transitionFocus(db, {
          id: goal.id,
          state: "done",
          evidence: [`children ${done}/${states.length} done`],
          system: true,
          systemKind: "internal-migration",
          systemReason: GOAL_SETTLED_REASON,
          now,
        }),
      )
      if (settled) changes.push({ id: goal.id, rule: "goal-settled", from: goal.state, to: "done" })
      continue
    }
    const alreadyParked =
      goal.state === "blocked" &&
      (goal.blockedBy ?? []).some((ref) => ref.kind === "user" && ref.note === GOAL_CHILD_DROPPED_NOTE)
    if (alreadyParked) continue
    const parked = writeOrAbsorb(goal, () =>
      transitionFocus(db, {
        id: goal.id,
        state: "blocked",
        why: GOAL_CHILD_DROPPED_WHY,
        blockedBy: [{ kind: "user", note: GOAL_CHILD_DROPPED_NOTE }],
        system: true,
        systemKind: "internal-migration",
        systemReason: GOAL_SETTLED_REASON,
        now,
      }),
    )
    if (parked) changes.push({ id: goal.id, rule: "goal-settled", from: goal.state, to: "blocked" })
  }
  return changes
}

function reconcileExitedTicket(
  db: MemoryDb,
  agentHome: string,
  item: FocusItem,
  now: Date,
): TicketReconcileChange | undefined {
  const jobs = (item.blockedBy ?? []).flatMap((ref) =>
    ref.kind === "job" ? [{ id: ref.id, reading: readJobRef(agentHome, ref.id) }] : [],
  )
  if (jobs.length === 0) return undefined
  if (jobs.some((job) => job.reading.outcome === "missing" || jobRefPending(job.reading.outcome))) {
    return undefined
  }
  const target = jobs.find((job) => job.reading.outcome !== "succeeded") ?? jobs[0]
  const settled = settleTicketIfExited(db, { agentHome, focusId: item.id, jobId: target.id, now })
  if (settled === undefined) return undefined
  const rule = settled.state === "open" ? ("orphan-resumed" as const) : ("exited" as const)
  return { id: item.id, rule, from: item.state, to: settled.state }
}

function writeReconciledTicket(
  db: MemoryDb,
  item: FocusItem,
  next: { state: FocusState; why: string | null; evidence: FocusEvidence[] },
  now: Date,
): boolean {
  const evidence = evidenceJson(next.evidence)
  const blockedBy = blockedByJson(next.state === "done" ? [] : item.blockedBy ?? [])
  const why = cleanFocusField(item.why) ?? null
  if (
    item.state === next.state &&
    why === next.why &&
    evidenceJson(item.evidence ?? []) === evidence &&
    blockedByJson(item.blockedBy ?? []) === blockedBy
  ) {
    return false
  }
  transitionFocus(db, {
    id: item.id,
    state: next.state,
    evidence: next.evidence,
    ...(next.state === "blocked" && next.why !== null ? { why: next.why } : {}),
    ...(next.state === "open" ? { clearWhy: true } : {}),
    now,
    system: true,
    systemKind: "internal-migration",
    systemReason: `ticket reconciled to ${next.state}`,
  })
  return true
}

export function resolveBlocked(source: RefSource, item: FocusItem, now: number = Date.now()): BlockedEvaluation {
  const refs = (item.blockedBy ?? []).map((ref) => resolveRef(source, ref, now))
  return evaluateBlocked(item, refs)
}

interface OpenFocusRowArgs {
  id: string
  text: string
  title: string | undefined
  state: FocusState
  stamp: string
  evidence: FocusEvidence[]
  parent: string | undefined
  accept: string | undefined
  checks: FocusCheck[] | undefined
  why: string | undefined
  reason: string | undefined
  blockedBy: BlockedRef[]
  progress: FocusProgressRow
  key: string | null
  input: UpsertFocusInput
  now: Date
}

function openFocusRow(db: MemoryDb, args: OpenFocusRowArgs): FocusItem {
  const freshRefs = args.state === "done" ? [] : args.blockedBy
  assertNoFocusCycle(db, args.id, freshRefs)
  assertFocusParent(db, args.id, args.parent)
  const rowWhy = blockedTicketWhy({
    db,
    agentHome: args.input.agentHome,
    state: args.state,
    refs: freshRefs,
    why: args.state === "done" ? undefined : args.why,
    existingWhy: undefined,
    now: args.now,
  })
  insertFocusRow(db, {
    id: args.id,
    text: args.text,
    title: args.title ?? null,
    state: args.state,
    stamp: args.stamp,
    source: args.input.source ?? "agent",
    seq: args.input.seq ?? null,
    evidence: evidenceJson(args.evidence),
    accept: args.accept ?? null,
    checks: focusChecksJson(args.checks),
    why: rowWhy,
    reason: args.reason ?? null,
    blockedBy: blockedByJson(freshRefs),
    parent: args.parent ?? null,
    key: args.key,
    dispatchKind: inputDispatchKind(args.input),
    repo: cleanFocusField(args.input.repo) ?? null,
    parentProposalId: cleanFocusField(args.input.parentProposalId) ?? null,
    kind: inputKind(args.input),
    schedule: scheduleText(args.input.schedule, args.input.clearSchedule === true),
    progress: args.progress,
  })
  recordFocusOrigins(db, args.id, [
    ...(args.input.originSeqs ?? []),
    ...(args.input.seq === undefined ? [] : [args.input.seq]),
  ], args.now)
  return getFocus(db, args.id) as FocusItem
}

export function upsertFocus(db: MemoryDb, input: UpsertFocusInput): FocusItem {
  return writeFocus(db, {
    ...input,
    system: true,
    systemKind: "create-init",
    systemReason: "focus upsert wrote the row",
    skipTitleCheck: true,
  }).item
}

export interface FocusWriteResult {
  item: FocusItem
  outcome: FocusWriteOutcome
  changed: string[]
}

interface FocusWritePlan {
  target: FocusItem | undefined
  outcome: FocusWriteOutcome
  key: string | null
}

interface FocusWriteTarget {
  id: string | undefined
  text: string | undefined
  parent: string | undefined
  key: string | null
}

function focusKeyOf(value: string | undefined): string | null {
  return value === undefined ? null : focusKeySlug(value) || null
}

function findKeyedFocus(db: MemoryDb, key: string | null, parent: string | undefined): FocusItem | undefined {
  if (key === null) return undefined
  const scope = parent ?? ""
  return unsettledFocus(db).find((item) => item.key === key && (item.parent ?? "") === scope)
}

function findFocusTwin(db: MemoryDb, text: string, parent: string | undefined): FocusItem | undefined {
  const wanted = normalizeFocusText(text)
  const scope = parent ?? ""
  return unsettledFocus(db)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id))
    .find((item) => (item.parent ?? "") === scope && normalizeFocusText(item.text) === wanted)
}

function planFocusWrite(db: MemoryDb, asked: FocusWriteTarget): FocusWritePlan {
  const named = asked.id === undefined ? undefined : getFocus(db, asked.id)
  if (named !== undefined) return { target: named, outcome: "updated", key: asked.key }
  const keyed = findKeyedFocus(db, asked.key, asked.parent)
  if (keyed !== undefined) return { target: keyed, outcome: "reused-key", key: asked.key }
  if (asked.id !== undefined && asked.key !== null) return { target: undefined, outcome: "created", key: asked.key }
  const twin = asked.text === undefined || asked.text === "" ? undefined : findFocusTwin(db, asked.text, asked.parent)
  return twin === undefined
    ? { target: undefined, outcome: "created", key: asked.key }
    : { target: twin, outcome: "reused-name", key: asked.key }
}

function focusKeyHolder(db: MemoryDb, key: string | null, parent: string | undefined): string | undefined {
  return findKeyedFocus(db, key, parent)?.id
}

export function focusWriteOutcome(db: MemoryDb, asked: { id?: string; text?: string; key?: string; parent?: string }): FocusWriteOutcome {
  return planFocusWrite(db, { id: asked.id, text: asked.text, parent: cleanFocusField(asked.parent), key: focusKeyOf(asked.key) }).outcome
}

function duplicateKeyError(db: MemoryDb, key: string | null, parent: string | undefined): FocusError {
  const holder = findKeyedFocus(db, key, parent)
  if (holder !== undefined) {
    return new FocusError("duplicate-key", `focus key "${holder.key ?? ""}" is already held by ${holder.id}`, "key")
  }
  const label = key === null || key === "" ? "this focus key" : `focus key "${key}"`
  return new FocusError("duplicate-key", `${label} is already held by another live row`, "key")
}

interface ExistingFocusWrite {
  db: MemoryDb
  input: TransitionFocusInput
  plan: FocusWritePlan
  target: FocusItem
  state: FocusState
  stamp: string
  text: string | undefined
  title: string | undefined
  evidence: FocusEvidence[] | undefined
  parent: string | undefined
  accept: string | undefined
  checks: FocusCheck[] | undefined
  why: string | undefined
  reason: string | undefined
  blockedBy: BlockedRef[] | undefined
  progress: FocusProgressRow
  clearBlockedBy: boolean
  clearWhy: boolean
  preserveText: boolean
  now: Date
}

function updateExistingFocus(args: ExistingFocusWrite): FocusItem {
  const { db, input, plan, target, state } = args
  const refs = state === "done" ? [] : args.blockedBy ?? target.blockedBy ?? []
  assertNoFocusCycle(db, target.id, refs)
  assertFocusParent(db, target.id, args.parent)
  const scope = args.parent ?? target.parent
  const nextKey = plan.outcome === "updated" || target.key === undefined ? plan.key : null
  const carried = nextKey ?? target.key ?? null
  const holder = focusKeyHolder(db, carried, scope)
  const revives = isSettledFocusState(target.state) && !isSettledFocusState(state)
  const releasing = revives && holder !== undefined && holder !== target.id
  if (holder !== undefined && holder !== target.id && !releasing) throw duplicateKeyError(db, carried, scope)
  const merging = args.clearBlockedBy || plan.outcome !== "updated"
  const evidence = merging
    ? evidenceJson(mergeTicketEvidence(target.evidence, args.evidence ?? []))
    : args.evidence === undefined
      ? evidenceJson(target.evidence ?? [])
      : evidenceJson(args.evidence)
  updateFocusRow(db, {
    id: target.id,
    text: args.preserveText ? target.text : args.text === undefined || args.text === "" ? target.text : args.text,
    title: mergeFocusField(args.title, target.title),
    state,
    stamp: args.stamp,
    source: input.source ?? target.source ?? "agent",
    seq: input.seq ?? target.seq ?? null,
    evidence,
    accept: mergeFocusField(args.accept, target.accept),
    checks: focusChecksJson(mergeFocusChecks(args.checks, target.checks)),
    why: blockedTicketWhy({
      db,
      agentHome: input.agentHome,
      state,
      refs,
      why: state === "done" ? undefined : args.why,
      existingWhy: state === "done" || args.clearWhy ? undefined : target.why,
      now: args.now,
    }),
    reason: mergeFocusField(args.reason, target.reason),
    blockedBy: blockedByJson(refs),
    parent: args.parent ?? target.parent ?? null,
    key: nextKey,
    releaseKey: releasing,
    dispatchKind: inputDispatchKind(input),
    repo: cleanFocusField(input.repo) ?? null,
    parentProposalId: cleanFocusField(input.parentProposalId) ?? null,
    kind: inputKind(input),
    schedule: scheduleValue(input),
    progress: args.progress,
    watchdog: watchdogAdvanced(target, state, args.progress) ? "reset" : undefined,
  })
  if (isSettledFocusState(state) && !isSettledFocusState(target.state)) clearTransientRetries(db, target.id)
  if (args.preserveText && args.text !== undefined && args.text !== "") {
    appendFocusRevision(db, { focusId: target.id, kind: "append", text: args.text, now: args.now })
  }
  recordFocusOrigins(db, target.id, [
    ...(input.originSeqs ?? []),
    ...(input.seq === undefined ? [] : [input.seq]),
    ...(input.seq === undefined && target.seq !== undefined ? [target.seq] : []),
  ], args.now)
  return getFocus(db, target.id) as FocusItem
}

function requireFocusTarget(
  input: TransitionFocusInput,
  existing: FocusItem | undefined,
  text: string | undefined,
  title: string | undefined,
): void {
  if (existing !== undefined) return
  if (text === undefined || text === "") throw new Error("focus needs text when the id is new")
  if (title === undefined && input.skipTitleCheck !== true) {
    throw new FocusError("missing-field", "title must be a non-empty string", "title")
  }
}

function reusesOriginalText(
  plan: FocusWritePlan,
  existing: FocusItem | undefined,
  text: string | undefined,
  input: TransitionFocusInput,
): boolean {
  if (plan.outcome !== "reused-key" || input.overwriteText === true) return false
  if (existing === undefined || text === undefined || text === "") return false
  return text !== existing.text
}

export function writeFocus(db: MemoryDb, input: TransitionFocusInput): FocusWriteResult {
  const now = input.now ?? new Date()
  const stamp = now.toISOString()
  const text = input.text === undefined ? undefined : input.text.trim().slice(0, MAX_FOCUS_TEXT)
  const title = cleanFocusField(input.title)?.slice(0, MAX_FOCUS_TITLE)
  const id = typeof input.id === "string" && input.id.trim() !== "" ? input.id.trim() : undefined
  if (id === undefined && (text === undefined || text === "")) throw new Error("focus needs text or an id")
  const parent = cleanFocusField(input.parent)
  const accept = cleanFocusField(input.accept)
  if (input.accept !== undefined && accept === undefined) throw new FocusError("missing-field", "accept must be a non-empty string", "accept")
  const checks = resolveFocusChecks(input)
  const key = focusKeyOf(input.key)
  const plan = planFocusWrite(db, { id, text, parent, key })
  const existing = plan.target
  requireFocusTarget(input, existing, text, title)
  const state = isFocusState(input.state) ? input.state : existing?.state ?? DEFAULT_FOCUS_STATE
  const evidence = input.evidence === undefined ? undefined : normalizeEvidence(input.evidence)
  const clearWhy = input.clearWhy === true
  const why = clearWhy ? undefined : cleanFocusField(input.why)
  const reason = cleanFocusField(input.reason)
  const clearBlockedBy = input.clearBlockedBy === true
  if ((clearBlockedBy || clearWhy) && (evidence === undefined || evidence.length === 0)) {
    throw new FocusError("missing-field", "clear_blocked_by and clear_why require evidence", "evidence")
  }
  const blockedBy = clearBlockedBy ? [] : input.blockedBy === undefined ? undefined : normalizeBlockedRefs(input.blockedBy)
  const progress = resolveFocusProgress({ existing, asked: input, state, requireCheckpointOnHandoff: input.requireCheckpointOnHandoff === true })
  const preserveText = reusesOriginalText(plan, existing, text, input)
  assertFocusLanding(db, input, plan, state, blockedBy ?? existing?.blockedBy ?? [])
  try {
    const item =
      existing === undefined
        ? openFocusRow(db, {
            id: id ?? newFocusId(now),
            text: text ?? "",
            title,
            state,
            stamp,
            evidence: evidence ?? [],
            parent,
            accept,
            checks,
            why,
            reason,
            blockedBy: blockedBy ?? [],
            progress,
            key,
            input,
            now,
          })
        : updateExistingFocus({
            db,
            input,
            plan,
            target: existing,
            state,
            stamp,
            text,
            title,
            evidence,
            parent,
            accept,
            checks,
            why,
            reason,
            blockedBy,
            progress,
            clearBlockedBy,
            clearWhy,
            preserveText,
            now,
          })
    recordFocusStage(db, existing, item, now)
    recordFocusState(db, existing, item, now)
    return { item, outcome: plan.outcome, changed: existing === undefined ? [] : focusFieldDiff(existing, item) }
  } catch (error) {
    if (!isDuplicateFocusKey(error)) throw error
    throw duplicateKeyError(db, key, parent)
  }
}

export interface TransitionFocusInput extends UpsertFocusInput {
  system?: boolean
  systemKind?: string
  systemReason?: string
  sync?: FocusSyncOrigin
}

export function transitionFocus(db: MemoryDb, input: TransitionFocusInput): FocusItem {
  return writeFocus(db, { ...input, skipTitleCheck: true }).item
}

function isDeclaredSystemWrite(input: TransitionFocusInput): boolean {
  if (input.system !== true) return false
  if (cleanFocusField(input.systemReason) === undefined) return false
  return isFocusSystemKind(input.systemKind)
}

function assertFocusLanding(
  db: MemoryDb,
  input: TransitionFocusInput,
  plan: FocusWritePlan,
  state: FocusState,
  refs: BlockedRef[],
): void {
  const existing = plan.target
  const label = existing?.id ?? "new"
  const system = isDeclaredSystemWrite(input)
  const moving = existing !== undefined && existing.state !== state
  const landing = existing === undefined || moving
  if (landing && !system && existing !== undefined && isThinAirDone(existing.state, state)) {
    throw new FocusError("illegal-transition", `cannot move focus ${label} from ${existing.state} to ${state}: a done landing needs work recorded first`, "state")
  }
  const cleared = input.clearBlockedBy === true
  const decidedEvidence = input.evidence === undefined ? [] : normalizeEvidence(input.evidence)
  const effectiveChecks = normalizeFocusChecks(input.checks) ?? existing?.checks ?? []
  if (landing && state === "done" && effectiveChecks.length > 0) {
    const proof = deployGateProblem(effectiveChecks, [...(existing?.evidence ?? []), ...decidedEvidence])
    if (proof !== undefined) throw new FocusError("missing-field", `focus ${label}: ${proof}`, "checks")
  }
  const dropsRefs = cleared || (input.blockedBy !== undefined && normalizeBlockedRefs(input.blockedBy).length === 0)
  const keepsRefs = state !== "done" && state !== "dropped"
  if (landing && !system) {
    for (const field of FOCUS_REQUIREMENTS[state]) {
      if (field === "why" && state === "blocked" && refs.length > 0) continue
      if (!hasFocusField(input, existing, field)) {
        throw new FocusError("missing-field", `moving focus ${label} to ${state} requires ${field}`, field)
      }
    }
  }
  if ((cleared || input.clearWhy === true || (dropsRefs && keepsRefs && existing !== undefined)) && decidedEvidence.length === 0) {
    throw new FocusError("missing-field", `clearing the blockage on focus ${label} requires evidence`, "evidence")
  }
  const unlocking =
    existing !== undefined && !moving && (existing.blockedBy?.length ?? 0) > 0 && (cleared || dropsRefs)
  if (state === "blocked" && !system && !unlocking && refs.length === 0) {
    throw new FocusError("missing-field", `moving focus ${label} to blocked requires blocked_by`, "blocked_by")
  }
  const closes = existing !== undefined && moving && (input.kind ?? existing.kind) === "decision" ? existing : undefined
  if (closes !== undefined && state === "dropped") closeQuestionsForFocus(db, closes.id, "decision ticket dropped")
  if (closes !== undefined && state === "done") settleQuestionsForFocus(db, closes.id, SETTLED_QUESTION_ANSWER)
}

export function upsertFocusStrict(
  db: MemoryDb,
  input: UpsertFocusInput,
  sync?: FocusSyncOrigin,
): FocusItem {
  return transitionFocus(db, { ...input, ...(sync === undefined ? {} : { sync }) })
}

export function completeFocus(db: MemoryDb, id: string, now: Date = new Date()): FocusItem | undefined {
  if (getFocus(db, id) === undefined) return undefined
  return transitionFocus(db, {
    id,
    state: "done",
    now,
    system: true,
    systemKind: "panel-close",
    systemReason: "the focus was marked done from the panel",
  })
}

export function listFocusForPrompt(db: MemoryDb, opts: ListFocusForPromptOptions = {}): FocusItem[] {
  const now = opts.now ?? new Date()
  const limit =
    typeof opts.limit === "number" && Number.isFinite(opts.limit)
      ? Math.max(1, Math.trunc(opts.limit))
      : DEFAULT_PROMPT_FOCUS_LIMIT
  const rows = unsettledFocus(db)
  return orderFocusForDisplay(rows, { staleFirst: true, now }).slice(0, limit)
}

export function formatFocusLine(item: FocusItem, now: Date = new Date()): string {
  return kernelFormatFocusLine(item, now)
}

export function staleFocusLines(db: MemoryDb, now: Date = new Date()): string[] {
  return staleFocusItems(db, now).map((item) => formatFocusLine(item, now))
}

export function staleFocusItems(db: MemoryDb, now: Date = new Date()): FocusItem[] {
  return listFocusForPrompt(db)
    .filter((item) => item.kind !== "decision" && isStale(item, now))
}

export function focusPromptBlockWithIds(
  db: MemoryDb,
  opts: ListFocusForPromptOptions = {},
): { block: string; ids: string[] } {
  const now = opts.now ?? new Date()
  const items = listFocusForPrompt(db, { ...opts, now })
  const block = renderFocusPromptBlock(items.map((item) => formatFocusLine(item, now)))
  return { block, ids: items.map((item) => item.id) }
}

export function focusPromptBlock(db: MemoryDb, opts: ListFocusForPromptOptions = {}): string {
  return focusPromptBlockWithIds(db, opts).block
}

function resolveFocusChecks(input: UpsertFocusInput): FocusCheck[] | undefined {
  const problem = focusChecksRefusal(input.checks)
  if (problem !== undefined) throw new FocusError("invalid-check", problem, "checks")
  return normalizeFocusChecks(input.checks)
}

