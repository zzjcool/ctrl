import type { DatabaseSync } from "node:sqlite"
import { QUESTION_NOTE_MAX } from "../kernel/ask/questions.ts"
import { HUMAN_REVIEW_EVIDENCE } from "../kernel/focus/checks.ts"
import type { FocusNoticeKind } from "../kernel/events/notice.ts"
import { cleanNoticeSummary } from "../kernel/events/notice.ts"
import {
  DEFAULT_MAX_GOAL_CHILDREN,
  DEFAULT_MAX_RELAYS_PER_FOCUS,
  DEFAULT_MAX_SPLIT_FAN_OUT,
  clipOutcomeText,
  validateSplitChildren,
} from "../kernel/focus/outcome.ts"
import type {
  FocusOutcomeAskUser,
  FocusOutcomeBlocked,
  FocusOutcomeDone,
  FocusOutcomeDropped,
  FocusOutcomeNext,
  FocusOutcomeReview,
  FocusOutcomeSplit,
  StructuredFocusOutcome,
  StructuredFocusOutcomeKind,
} from "../kernel/focus/outcome.ts"
import type { BlockedRef, FocusEvidence, FocusItem } from "../kernel/focus/types.ts"
import { bumpLoopMetric } from "../memory/metrics.ts"
import {
  clearFocusLease,
  getFocus,
  goalChildStates,
  hasAppliedEvidence,
  incrementFocusRelayCount,
  isSettledFocusState,
  transitionFocus,
  upsertFocus,
} from "../memory/focus.ts"
import { createQuestion } from "../memory/questions.ts"
import { transaction } from "../memory/store-focus.ts"
import { oneLine } from "../shared/strings.ts"
import { settleFocusDoneReport } from "./focus-outcome.ts"
import { consumeDeliveredRevisions } from "./focus-revisions.ts"

export const WORKER_ADVANCE_SYSTEM_KIND = "worker-advance"

export const ADVANCE_TITLE_MAX = 120

export const ADVANCE_NOTE_MAX = 160

export interface FocusAdvanceTarget {
  focusId: string
  jobId: string
  repo?: string
}

export interface FocusQuestionInput {
  text: string
  options?: string[]
  key?: string
  focusId: string
}

export interface FocusQuestionCreated {
  id: string
  text: string
}

export interface FocusAdvanceNotice {
  focusId: string
  kind: FocusNoticeKind
  title: string
  summary: string
  jobId?: string
  questionId?: string
}

export interface FocusAdvanceLimits {
  maxRelaysPerFocus: number
  maxSplitFanOut: number
  maxGoalChildren: number
}

export type FocusAdvanceLimitsSource = Partial<FocusAdvanceLimits>

export interface FocusAdvanceDeps {
  now?: () => Date
  notice?: (notice: FocusAdvanceNotice) => void
  notifyScheduler?: () => void
  question?: (input: FocusQuestionInput) => FocusQuestionCreated | undefined
  questionAsked?: (question: FocusQuestionCreated) => void
  limits?: () => FocusAdvanceLimitsSource
}

export interface FocusAdvanceResult {
  item: FocusItem | undefined
  action: StructuredFocusOutcomeKind
  questionId?: string
  blocked?: boolean
  why?: string
}

export function advanceFocusOutcome(
  db: DatabaseSync,
  target: FocusAdvanceTarget,
  outcome: StructuredFocusOutcome,
  deps: FocusAdvanceDeps = {},
): FocusAdvanceResult {
  const item = getFocus(db, target.focusId)
  if (item === undefined) return { item: undefined, action: outcome.outcome }
  if (isSettledFocusState(item.state) || hasAppliedEvidence(item)) {
    return { item, action: outcome.outcome }
  }
  const now = (deps.now ?? (() => new Date()))()
  if (outcome.outcome === "done") return advanceDone(db, item, target, outcome, deps, now)
  if (outcome.outcome === "review") return advanceReview(db, item, target, outcome, deps, now)
  if (outcome.outcome === "next") return advanceNext(db, item, target, outcome, deps, now)
  if (outcome.outcome === "ask_user") return advanceAskUser(db, item, target, outcome, deps, now)
  if (outcome.outcome === "split") return advanceSplit(db, item, target, outcome, deps, now)
  if (outcome.outcome === "blocked") return advanceBlocked(db, item, target, outcome, now)
  return advanceDropped(db, item, target, outcome, deps, now)
}

function doneEvidence(item: FocusItem, target: FocusAdvanceTarget, outcome: FocusOutcomeDone): FocusEvidence[] {
  return [
    ...(item.evidence ?? []),
    { kind: "job", id: target.jobId },
    ...(outcome.evidence ?? []),
    outcome.summary,
  ]
}

function advanceDone(
  db: DatabaseSync,
  item: FocusItem,
  target: FocusAdvanceTarget,
  outcome: FocusOutcomeDone,
  deps: FocusAdvanceDeps,
  now: Date,
): FocusAdvanceResult {
  consumeDeliveredRevisions(db, item.id, target.jobId, now)
  const settled = settleFocusDoneReport(db, {
    item,
    target,
    detail: outcome.summary,
    evidence: doneEvidence(item, target, outcome),
    now,
    ...(outcome.commit === undefined ? {} : { commit: outcome.commit }),
    onReview: (notice) =>
      noticeOf(deps, {
        focusId: notice.focusId,
        kind: "review",
        title: oneLine(notice.title, ADVANCE_TITLE_MAX),
        summary: notice.why,
        jobId: notice.jobId,
      }),
  })
  clearFocusLease(db, item.id)
  return { item: settled, action: "done" }
}

function advanceReview(
  db: DatabaseSync,
  item: FocusItem,
  target: FocusAdvanceTarget,
  outcome: FocusOutcomeReview,
  deps: FocusAdvanceDeps,
  now: Date,
): FocusAdvanceResult {
  const why = clipOutcomeText(outcome.summary, ADVANCE_NOTE_MAX)
  const parked = transitionFocus(db, {
    id: item.id,
    state: "review",
    why,
    blockedBy: [{ kind: "user", note: why }],
    evidence: [
      ...(item.evidence ?? []),
      { kind: "job", id: target.jobId },
      HUMAN_REVIEW_EVIDENCE,
      ...(outcome.evidence ?? []),
      `等人判断：${why}`,
    ],
    now,
    system: true,
    systemKind: WORKER_ADVANCE_SYSTEM_KIND,
    systemReason: `worker ${target.jobId} asked for a human review`,
  })
  clearFocusLease(db, item.id)
  noticeOf(deps, {
    focusId: item.id,
    kind: "review",
    title: titleOf(item),
    summary: `worker 说这活要人判断：${why}`,
    jobId: target.jobId,
  })
  return { item: parked, action: "review" }
}

function relayLimitWhy(max: number, checkpoint: string): string {
  return `自动接力已达上限（${max} 轮），checkpoint: ${oneLine(checkpoint, ADVANCE_NOTE_MAX)}`
}

function relayLimitNote(max: number): string {
  return `自动接力已连续 ${max} 轮，等你确认下一步`
}

function advanceNext(
  db: DatabaseSync,
  item: FocusItem,
  target: FocusAdvanceTarget,
  outcome: FocusOutcomeNext,
  deps: FocusAdvanceDeps,
  now: Date,
): FocusAdvanceResult {
  const limits = limitsOf(deps)
  const used = item.relayCount ?? 0
  const resolved = resolveNextStage(item, outcome)
  if ("refused" in resolved) {
    bumpLoopMetric(db, "guardrailTrips")
    const why = `接力被拒绝：${resolved.refused}`
    const parked = parkBlocked(
      db,
      item,
      target,
      why,
      deps,
      now,
      `worker ${target.jobId} named a stage the plan does not carry`,
    )
    return { ...parked, action: "next", blocked: true, why }
  }
  const stage = resolved.stage
  const evidence: FocusEvidence[] = [
    ...(item.evidence ?? []),
    { kind: "job", id: target.jobId },
    `第 ${used + 1} 轮接力：${outcome.nextTask}`,
    ...(outcome.completedStage === undefined ? [] : [`完成阶段：${outcome.completedStage}`]),
  ]
  if (used >= limits.maxRelaysPerFocus) {
    bumpLoopMetric(db, "guardrailTrips")
    const why = relayLimitWhy(limits.maxRelaysPerFocus, outcome.checkpoint)
    const blocked = transitionFocus(db, {
      id: item.id,
      state: "blocked",
      why,
      blockedBy: [{ kind: "user", note: relayLimitNote(limits.maxRelaysPerFocus) }],
      evidence,
      now,
      system: true,
      systemKind: WORKER_ADVANCE_SYSTEM_KIND,
      systemReason: `worker ${target.jobId} asked for relay ${used + 1} and the cap is spent`,
    })
    clearFocusLease(db, item.id)
    noticeOf(deps, {
      focusId: item.id,
      kind: "blocked_user",
      title: titleOf(item),
      summary: why,
      jobId: target.jobId,
    })
    return { item: blocked, action: "next", blocked: true, why }
  }
  consumeDeliveredRevisions(db, item.id, target.jobId, now)
  incrementFocusRelayCount(db, item.id)
  clearFocusLease(db, item.id)
  const advanced = transitionFocus(db, {
    id: item.id,
    state: "open",
    blockedBy: [],
    clearWhy: true,
    evidence,
    checkpoint: outcome.checkpoint,
    ...(stage === undefined ? {} : { stage }),
    now,
    system: true,
    systemKind: WORKER_ADVANCE_SYSTEM_KIND,
    systemReason: `worker ${target.jobId} handed the focus off to: ${outcome.nextTask}`,
  })
  deps.notifyScheduler?.()
  return { item: advanced, action: "next" }
}

type NextStageResolution = { stage: string | undefined } | { refused: string }

function resolveNextStage(item: FocusItem, outcome: FocusOutcomeNext): NextStageResolution {
  const wanted = outcome.nextStage
  if (wanted === undefined) return { stage: undefined }
  const plan = item.plan ?? []
  if (plan.length === 0) return { stage: undefined }
  if (plan.some((entry) => entry.id === wanted)) return { stage: wanted }
  const ids = plan.map((entry) => entry.id).join(", ")
  return { refused: `stage "${wanted}" 不是计划里的阶段 id：nextStage 必须原样照抄计划里的某个 id（合法 id：${ids}）` }
}

function advanceAskUser(
  db: DatabaseSync,
  item: FocusItem,
  target: FocusAdvanceTarget,
  outcome: FocusOutcomeAskUser,
  deps: FocusAdvanceDeps,
  now: Date,
): FocusAdvanceResult {
  const create = deps.question ?? ((input: FocusQuestionInput) => createFocusQuestion(db, input, now))
  let question: FocusQuestionCreated | undefined
  try {
    question = create({
      text: outcome.question,
      focusId: item.id,
      ...(outcome.options === undefined ? {} : { options: outcome.options }),
      ...(outcome.key === undefined ? {} : { key: outcome.key }),
    })
  } catch {
    question = undefined
  }
  const evidence: FocusEvidence[] = [...(item.evidence ?? []), { kind: "job", id: target.jobId }]
  if (question === undefined) {
    const why = `worker ${target.jobId} 想请你定一件事，但问句没写进库：${outcome.question}`
    const parked = transitionFocus(db, {
      id: item.id,
      state: "blocked",
      why,
      blockedBy: [{ kind: "user", note: clipOutcomeText(outcome.question, QUESTION_NOTE_MAX) }],
      evidence,
      now,
      system: true,
      systemKind: WORKER_ADVANCE_SYSTEM_KIND,
      systemReason: `worker ${target.jobId} asked the user and the question could not be stored`,
    })
    clearFocusLease(db, item.id)
    noticeOf(deps, { focusId: item.id, kind: "blocked_user", title: titleOf(item), summary: why, jobId: target.jobId })
    return { item: parked, action: "ask_user", blocked: true, why }
  }
  const parked = transitionFocus(db, {
    id: item.id,
    state: "blocked",
    why: clipOutcomeText(outcome.question, QUESTION_NOTE_MAX),
    blockedBy: [{ kind: "user", id: question.id, note: clipOutcomeText(question.text, QUESTION_NOTE_MAX) }],
    evidence,
    now,
    system: true,
    systemKind: WORKER_ADVANCE_SYSTEM_KIND,
    systemReason: `worker ${target.jobId} asked question ${question.id}`,
  })
  clearFocusLease(db, item.id)
  try {
    deps.questionAsked?.(question)
  } catch {}
  noticeOf(deps, {
    focusId: item.id,
    kind: "blocked_user",
    title: titleOf(item),
    summary: clipOutcomeText(outcome.question, ADVANCE_NOTE_MAX),
    jobId: target.jobId,
    questionId: question.id,
  })
  return { item: parked, action: "ask_user", questionId: question.id }
}

function createFocusQuestion(
  db: DatabaseSync,
  input: FocusQuestionInput,
  now: Date,
): FocusQuestionCreated | undefined {
  if (input.text.trim() === "") return undefined
  return createQuestion(db, {
    text: input.text,
    focusId: input.focusId,
    ...(input.options === undefined || input.options.length === 0 ? {} : { options: input.options }),
    ...(input.key === undefined ? {} : { key: input.key }),
    now,
  })
}

interface SplitPlan {
  children: Array<{
    title: string
    text: string
    accept: string
    key?: string
    dispatchKind?: "delegate" | "self-edit"
    dependsOn?: string[]
  }>
}

const SPLIT_SYSTEM_REASON = "worker split the focus into child tasks"

function advanceSplit(
  db: DatabaseSync,
  item: FocusItem,
  target: FocusAdvanceTarget,
  outcome: FocusOutcomeSplit,
  deps: FocusAdvanceDeps,
  now: Date,
): FocusAdvanceResult {
  const limits = limitsOf(deps)
  const existingActive = activeChildCount(db, item.id)
  const checked = validateSplitChildren(outcome.children, {
    existingActive,
    maxFanOut: limits.maxSplitFanOut,
    maxGoalChildren: limits.maxGoalChildren,
  })
  if (!checked.ok) {
    bumpLoopMetric(db, "guardrailTrips")
    const why = `拆解被拒绝：${checked.why}`
    return parkBlocked(db, item, target, why, deps, now)
  }
  const plan: SplitPlan = { children: checked.children }
  try {
    transaction(db, () => {
      applySplit(db, item, target, plan, now)
    })
  } catch (error) {
    const why = `拆解失败：${error instanceof Error ? error.message : String(error)}`
    return parkBlocked(db, item, target, why, deps, now)
  }
  deps.notifyScheduler?.()
  const goal = getFocus(db, item.id) ?? item
  return { item: goal, action: "split" }
}

function applySplit(
  db: DatabaseSync,
  item: FocusItem,
  target: FocusAdvanceTarget,
  plan: SplitPlan,
  now: Date,
): FocusItem[] {
  transitionFocus(db, {
    id: item.id,
    state: "open",
    kind: "goal",
    blockedBy: [],
    clearWhy: true,
    evidence: [...(item.evidence ?? []), { kind: "job", id: target.jobId }, `拆成 ${plan.children.length} 个子任务`],
    now,
    system: true,
    systemKind: WORKER_ADVANCE_SYSTEM_KIND,
    systemReason: SPLIT_SYSTEM_REASON,
  })
  clearFocusLease(db, item.id)
  const created: FocusItem[] = []
  const ids = new Map<string, string>()
  for (const child of plan.children) {
    const opened = upsertFocus(db, {
      text: child.text,
      title: child.title,
      accept: child.accept,
      parent: item.id,
      state: "open",
      ...(child.key === undefined ? {} : { key: child.key }),
      ...(child.dispatchKind === undefined ? {} : { dispatchKind: child.dispatchKind }),
      now,
    })
    created.push(opened)
    if (child.key !== undefined) ids.set(child.key, opened.id)
  }
  for (const [index, child] of plan.children.entries()) {
    const dependsOn = child.dependsOn ?? []
    if (dependsOn.length === 0) continue
    const opened = created[index]
    if (opened === undefined) continue
    const refs: BlockedRef[] = dependsOn.flatMap((key) => {
      const id = ids.get(key)
      return id === undefined ? [] : [{ kind: "focus" as const, id }]
    })
    if (refs.length === 0) continue
    created[index] = transitionFocus(db, {
      id: opened.id,
      blockedBy: refs,
      evidence: [`依赖同批子任务：${dependsOn.join("、")}`],
      now,
      system: true,
      systemKind: WORKER_ADVANCE_SYSTEM_KIND,
      systemReason: `the worker made ${opened.id} wait for its sibling tasks`,
    })
  }
  return created
}

function parkBlocked(
  db: DatabaseSync,
  item: FocusItem,
  target: FocusAdvanceTarget,
  why: string,
  deps: FocusAdvanceDeps,
  now: Date,
  systemReason = `worker ${target.jobId} split the focus and the guard refused it`,
): FocusAdvanceResult {
  const blocked = transitionFocus(db, {
    id: item.id,
    state: "blocked",
    why,
    blockedBy: [{ kind: "user", note: clipOutcomeText(why, QUESTION_NOTE_MAX) }],
    evidence: [...(item.evidence ?? []), { kind: "job", id: target.jobId }],
    now,
    system: true,
    systemKind: WORKER_ADVANCE_SYSTEM_KIND,
    systemReason,
  })
  clearFocusLease(db, item.id)
  noticeOf(deps, {
    focusId: item.id,
    kind: "blocked_user",
    title: titleOf(item),
    summary: clipOutcomeText(why, ADVANCE_NOTE_MAX),
    jobId: target.jobId,
  })
  return { item: blocked, action: "split", blocked: true, why }
}

function activeChildCount(db: DatabaseSync, goalId: string): number {
  return goalChildStates(db, goalId).filter((state) => !isSettledFocusState(state)).length
}

function advanceBlocked(
  db: DatabaseSync,
  item: FocusItem,
  target: FocusAdvanceTarget,
  outcome: FocusOutcomeBlocked,
  now: Date,
): FocusAdvanceResult {
  const refs: BlockedRef[] =
    outcome.blockedBy === undefined || outcome.blockedBy.length === 0
      ? [{ kind: "user", note: clipOutcomeText(outcome.why, QUESTION_NOTE_MAX) }]
      : outcome.blockedBy
  const parked = transitionFocus(db, {
    id: item.id,
    state: "blocked",
    why: outcome.why,
    blockedBy: refs,
    evidence: [...(item.evidence ?? []), { kind: "job", id: target.jobId }],
    now,
    system: true,
    systemKind: WORKER_ADVANCE_SYSTEM_KIND,
    systemReason: `worker ${target.jobId} reported blocked`,
  })
  clearFocusLease(db, item.id)
  return { item: parked, action: "blocked" }
}

function advanceDropped(
  db: DatabaseSync,
  item: FocusItem,
  target: FocusAdvanceTarget,
  outcome: FocusOutcomeDropped,
  deps: FocusAdvanceDeps,
  now: Date,
): FocusAdvanceResult {
  const dropped = transitionFocus(db, {
    id: item.id,
    state: "dropped",
    reason: outcome.reason,
    evidence: [...(item.evidence ?? []), { kind: "job", id: target.jobId }],
    now,
    system: true,
    systemKind: WORKER_ADVANCE_SYSTEM_KIND,
    systemReason: `worker ${target.jobId} reported dropped`,
  })
  clearFocusLease(db, item.id)
  noticeOf(deps, {
    focusId: item.id,
    kind: "dropped",
    title: titleOf(item),
    summary: clipOutcomeText(outcome.reason, ADVANCE_NOTE_MAX),
    jobId: target.jobId,
  })
  return { item: dropped, action: "dropped" }
}

export function limitsOf(deps: FocusAdvanceDeps): FocusAdvanceLimits {
  const asked = deps.limits?.() ?? {}
  return {
    maxRelaysPerFocus: nonNegative(asked.maxRelaysPerFocus, DEFAULT_MAX_RELAYS_PER_FOCUS),
    maxSplitFanOut: positive(asked.maxSplitFanOut, DEFAULT_MAX_SPLIT_FAN_OUT),
    maxGoalChildren: positive(asked.maxGoalChildren, DEFAULT_MAX_GOAL_CHILDREN),
  }
}

function titleOf(item: FocusItem): string {
  return oneLine(item.title ?? item.text, ADVANCE_TITLE_MAX)
}

function noticeOf(deps: FocusAdvanceDeps, notice: FocusAdvanceNotice): void {
  const summary = cleanNoticeSummary(notice.summary, ADVANCE_NOTE_MAX)
  try {
    deps.notice?.(summary === "" ? notice : { ...notice, summary })
  } catch {}
}

function positive(value: number | undefined, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return fallback
  return Math.trunc(value)
}

function nonNegative(value: number | undefined, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return fallback
  return Math.trunc(value)
}
