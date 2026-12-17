import {
  QUESTION_FOCUS_ACCEPT,
  QUESTION_FOCUS_TEXT_MAX,
  SETTLED_QUESTION_ANSWER,
  closeQuestionsForFocus,
  openQuestions,
  questionNote, withdrawQuestion,
  setQuestionFocus,
  settleQuestionsForFocus,
} from "./questions.ts"
import type { Question } from "./questions.ts"
import { focusKeySlug } from "./focus-key.ts"
import { questionTitle } from "./focus-title.ts"
import { blockedByJson, evidenceJson, insertFocusRow, isDuplicateFocusKey, updateFocusRow } from "./focus-row.ts"
import {
  insertFocusStateEventRow,
  listRearmableFocusRows,
  listUnsettledGoalRows,
  type MemoryDb,
} from "./store-focus.ts"
import { oneLine, errorMessage } from "../shared/strings.ts"
import { renderFocusPromptBlock } from "./focus-prompt.ts"
import { nextScheduleAt } from "./schedule.ts"
import { newPrefixedId } from "./values.ts"

export { BLOCKED_REF_KINDS, FOCUS_STATES, FocusError } from "./focus-types.ts"
export type { BlockedRef, EvidenceRef, EvidenceRefKind, FocusErrorCode, FocusEvidence, FocusProgress, FocusStage, FocusState, FocusWriteOutcome } from "./focus-types.ts"
import { FocusError } from "./focus-types.ts"
import type { BlockedRef, FocusEvidence, FocusProgressInput, FocusState, FocusWriteOutcome } from "./focus-types.ts"
import type { BlockedEvaluation, FocusItem, ResolvedRef } from "../kernel/focus/types.ts"
import type { FocusCheck } from "../kernel/focus/checks.ts"
import { deployGateProblem, focusChecksJson, focusChecksRefusal, normalizeFocusChecks } from "../kernel/focus/checks.ts"
export type { BlockedEvaluation, FocusDispatchKind, FocusItem, FocusKind, ResolvedRef } from "../kernel/focus/types.ts"
export { FOCUS_DISPATCH_KINDS, FOCUS_KINDS } from "../kernel/focus/types.ts"
import { evaluateBlocked, isSettledFocusState } from "../kernel/focus/rules.ts"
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
  isStale,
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
  isStale,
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
import { DEFAULT_PROMPT_FOCUS_LIMIT, formatFocusLine as kernelFormatFocusLine } from "../kernel/focus/view.ts"
export { BLOCKED_WHY_LINE_MAX, DEFAULT_PROMPT_FOCUS_LIMIT, WAITING_QUESTION_MAX } from "../kernel/focus/view.ts"
export { UNSETTLED_FOCUS_SQL } from "./store-focus.ts"
import { focusChildren, focusFromRow } from "./focus-from-row.ts"
export { focusChildren, focusFromRow } from "./focus-from-row.ts"
import { readJobRef } from "./focus-job-ref.ts"
export { readJobRef } from "./focus-job-ref.ts"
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
import { blockedTicketWhy, blockedWhyNote } from "./focus-blocked-why.ts"
export { blockedWhyNote } from "./focus-blocked-why.ts"
import { newFocusId } from "./focus-ids.ts"
export { newFocusId } from "./focus-ids.ts"

export const DISPATCH_TICKET_SOURCES = ["chat", "self-edit", "backfill"] as const

export type DispatchTicketSource = (typeof DISPATCH_TICKET_SOURCES)[number]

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

export function decisionTicketKey(questionKey: string): string {
  return `ask/${questionKey}`
}

function appendFocusStateEvent(
  db: MemoryDb,
  input: { focusId: string; from: string | null; to: string; now: Date },
): void {
  try {
    insertFocusStateEventRow(db, {
      id: newPrefixedId("fse", input.now),
      at: input.now.toISOString(),
      focusId: input.focusId,
      from: input.from,
      to: input.to,
    })
  } catch (error) {
    process.stderr.write(`ctrl: state event for ${input.focusId} was not written: ${errorMessage(error)}\n`)
  }
}

function recordStateChange(
  db: MemoryDb,
  before: { state: string } | undefined,
  after: { id: string; state: string },
  now: Date,
): void {
  if (before === undefined || before.state === after.state) return
  appendFocusStateEvent(db, { focusId: after.id, from: before.state, to: after.state, now })
}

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
  const flat = oneLine(text); return flat.length <= QUESTION_FOCUS_TEXT_MAX ? flat : `${flat.slice(0, QUESTION_FOCUS_TEXT_MAX - 1)}…`
}

export function adoptOrphanQuestionFocus(db: MemoryDb, now: Date = new Date()): string[] {
  const adopted: string[] = []
  for (const question of openQuestions(db)) {
    const focus = question.focusId === undefined ? undefined : getFocus(db, question.focusId)
    if (focus !== undefined && isSettledFocusState(focus.state)) withdrawQuestion(db, { id: question.id, reason: "所属 focus 已结束，问句随 focus 关闭", now })
    if (focus !== undefined) continue
    const opened = openQuestionTicket(db, question, now)
    if (opened === undefined) continue
    setQuestionFocus(db, question.id, opened.id)
    adopted.push(opened.id)
  }
  return adopted
}

export interface TicketReconcileChange {
  id: string
  rule: string
  from: FocusState
  to: FocusState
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

export function reconcileTickets(input: TicketReconcileInput): TicketReconcileResult {
  const { db, agentHome } = input
  const now = input.now ?? new Date()
  adoptOrphanQuestionFocus(db, now)
  const source: RefContext = { db, agentHome }
  const changed: TicketReconcileChange[] = []
  let whyFilled = 0
  for (let pass = 0; pass < RECONCILE_PASSES; pass += 1) {
    let touched = 0
    for (const item of unsettledFocus(db)) {
      try {
        const settled = reconcileBlockedRow(db, item, source, agentHome, now)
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

function reconcileBlockedRow(
  db: MemoryDb,
  item: FocusItem,
  source: RefContext,
  agentHome: string,
  now: Date,
): { change: TicketReconcileChange; whyFilled?: true } | undefined {
  if (item.state !== "blocked") return undefined
  const refs = item.blockedBy ?? []
  if (refs.length === 0) return undefined
  const resolved = refs.map((ref) => resolveRef(source, ref, now.getTime()))
  if (!resolved.every((ref) => ref.met)) return fillBlockedWhy(db, item, source, refs, now)
  const jobs = refs.flatMap((ref) => (ref.kind === "job" ? [{ id: ref.id, reading: readJobRef(agentHome, ref.id) }] : []))
  const succeeded = jobs.filter((job) => job.reading.outcome === "succeeded")
  const done = item.kind === "decision" || succeeded.length > 0
  const evidence = done
    ? mergeTicketEvidence(item.evidence, [
        ...refs.filter((ref) => ref.kind === "job").map((ref) => ({ kind: "job" as const, id: ref.id })),
        ...succeeded.map(() => "exit=0"),
      ])
    : mergeTicketEvidence(item.evidence, ["dependencies met"])
  const nextState: FocusState = done ? "done" : "open"
  if (!writeReconciledTicket(db, item, { state: nextState, why: null, evidence }, now)) return undefined
  return { change: { id: item.id, rule: "dependencies-met", from: item.state, to: nextState } }
}

function fillBlockedWhy(
  db: MemoryDb,
  item: FocusItem,
  source: RefContext,
  refs: BlockedRef[],
  now: Date,
): { change: TicketReconcileChange; whyFilled: true } | undefined {
  if (cleanFocusField(item.why) !== undefined) return undefined
  const note = blockedWhyNote(source, refs, now.getTime())
  if (!writeReconciledTicket(db, item, { state: "blocked", why: note, evidence: item.evidence ?? [] }, now)) {
    return undefined
  }
  return { change: { id: item.id, rule: "why-filled", from: "blocked", to: "blocked" }, whyFilled: true }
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
    let armed = true
    try {
      transitionFocus(db, {
        id: item.id,
        state: "blocked",
        why: `定时重臂：下次 ${until}`,
        blockedBy: [{ kind: "signal", name: SCHEDULE_SIGNAL_NAME, until }],
        system: true,
        systemKind: "internal-migration",
        systemReason: SCHEDULE_REARM_REASON,
        now,
      })
    } catch (error) {
      absorbDuplicateKey(item, error)
      armed = false
    }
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
      const settled = settleGoalRow(db, goal, {
        state: "done",
        evidence: [`children ${done}/${states.length} done`],
        now,
      })
      if (settled) changes.push({ id: goal.id, rule: "goal-settled", from: goal.state, to: "done" })
      continue
    }
    const alreadyParked =
      goal.state === "blocked" &&
      (goal.blockedBy ?? []).some((ref) => ref.kind === "user" && ref.note === GOAL_CHILD_DROPPED_NOTE)
    if (alreadyParked) continue
    const parked = settleGoalRow(db, goal, {
      state: "blocked",
      why: GOAL_CHILD_DROPPED_WHY,
      blockedBy: [{ kind: "user", note: GOAL_CHILD_DROPPED_NOTE }],
      now,
    })
    if (parked) changes.push({ id: goal.id, rule: "goal-settled", from: goal.state, to: "blocked" })
  }
  return changes
}

function settleGoalRow(
  db: MemoryDb,
  goal: FocusItem,
  next: { state: FocusState; evidence?: FocusEvidence[]; why?: string; blockedBy?: BlockedRef[]; now: Date },
): boolean {
  try {
    transitionFocus(db, {
      id: goal.id,
      state: next.state,
      ...(next.evidence === undefined ? {} : { evidence: next.evidence }),
      ...(next.why === undefined ? {} : { why: next.why }),
      ...(next.blockedBy === undefined ? {} : { blockedBy: next.blockedBy }),
      system: true,
      systemKind: "internal-migration",
      systemReason: GOAL_SETTLED_REASON,
      now: next.now,
    })
    return true
  } catch (error) {
    absorbDuplicateKey(goal, error)
    return false
  }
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
  })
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

export function focusWriteOutcome(
  db: MemoryDb,
  asked: { id?: string; text?: string; key?: string; parent?: string },
): FocusWriteOutcome {
  return planFocusWrite(db, {
    id: asked.id,
    text: asked.text,
    parent: cleanFocusField(asked.parent),
    key: focusKeyOf(asked.key),
  }).outcome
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
  clearBlockedBy: boolean
  clearWhy: boolean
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
  const nextText =
    plan.outcome === "reused-key" && input.overwriteText !== true
      ? target.text
      : args.text === undefined || args.text === ""
        ? target.text
        : args.text
  updateFocusRow(db, {
    id: target.id,
    text: nextText,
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
  })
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
  if (input.accept !== undefined && accept === undefined) {
    throw new FocusError("missing-field", "accept must be a non-empty string", "accept")
  }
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
            clearBlockedBy,
            clearWhy,
            now,
          })
    recordStateChange(db, existing, item, now)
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

function landingChecks(
  existing: FocusItem | undefined,
  state: FocusState,
  input: TransitionFocusInput,
  decidedEvidence: FocusEvidence[],
  landing: boolean,
): void {
  if (!landing || state !== "done") return
  const effectiveChecks = normalizeFocusChecks(input.checks) ?? existing?.checks ?? []
  if (effectiveChecks.length === 0) return
  const proof = deployGateProblem(effectiveChecks, [...(existing?.evidence ?? []), ...decidedEvidence])
  if (proof !== undefined) throw new FocusError("missing-field", `focus ${existing?.id ?? "new"}: ${proof}`, "checks")
}

function landingRequirements(
  existing: FocusItem | undefined,
  state: FocusState,
  input: TransitionFocusInput,
  refs: BlockedRef[],
  landing: boolean,
  system: boolean,
): void {
  if (!landing || system) return
  for (const field of FOCUS_REQUIREMENTS[state]) {
    if (field === "why" && state === "blocked" && refs.length > 0) continue
    if (!hasFocusField(input, existing, field)) {
      throw new FocusError("missing-field", `moving focus ${existing?.id ?? "new"} to ${state} requires ${field}`, field)
    }
  }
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
    throw new FocusError(
      "illegal-transition",
      `cannot move focus ${label} from ${existing.state} to ${state}: a done landing needs work recorded first`,
      "state",
    )
  }
  const decidedEvidence = input.evidence === undefined ? [] : normalizeEvidence(input.evidence)
  landingChecks(existing, state, input, decidedEvidence, landing)
  const cleared = input.clearBlockedBy === true
  const dropsRefs = cleared || (input.blockedBy !== undefined && normalizeBlockedRefs(input.blockedBy).length === 0)
  const keepsRefs = state !== "done" && state !== "dropped"
  landingRequirements(existing, state, input, refs, landing, system)
  if ((cleared || input.clearWhy === true || (dropsRefs && keepsRefs && existing !== undefined)) && decidedEvidence.length === 0) {
    throw new FocusError("missing-field", `clearing the blockage on focus ${label} requires evidence`, "evidence")
  }
  const unlocking = existing !== undefined && !moving && (existing.blockedBy?.length ?? 0) > 0 && (cleared || dropsRefs)
  if (state === "blocked" && !system && !unlocking && refs.length === 0) {
    throw new FocusError("missing-field", `moving focus ${label} to blocked requires blocked_by`, "blocked_by")
  }
  const closes = existing !== undefined && moving && (input.kind ?? existing.kind) === "decision" ? existing : undefined
  if (closes !== undefined && state === "dropped") closeQuestionsForFocus(db, closes.id, "focus dropped")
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
