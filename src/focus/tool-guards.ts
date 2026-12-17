import { getActorFocus } from "../memory/focus-actor-ledger.ts"
import type { ActorFocusRecord } from "../memory/focus-actor-ledger.ts"
import type { MemoryDb } from "../memory/store-sqlite.ts"
import type { ActorFocusState } from "../kernel/focus/actor-state.ts"
import type { FocusToolDeps } from "./tools.ts"
import type { FocusNoticeKind, TransitionOptions } from "./service-helpers.ts"
import { resolveFocusQuestion } from "./service-helpers.ts"

export interface FocusToolGuardDeps {
  db: MemoryDb
  createQuestion: ((input: { focusId: string; question: string; options?: string[] }) => Promise<{ questionId: string }> | { questionId: string }) | undefined
  applyTransition: (
    record: ActorFocusRecord,
    to: ActorFocusState,
    options: TransitionOptions,
  ) => { ok: true; focus: ActorFocusRecord } | { ok: false; error: string }
  hibernate: (focusId: string) => Promise<void>
  notice: (kind: FocusNoticeKind, focusId: string, text: string, questionId?: string) => void
}

export interface FocusToolGuards {
  onAskUser: (focusId: string) => FocusToolDeps["onAskUser"]
  onVerifiedDone: (focusId: string) => FocusToolDeps["onVerifiedDone"]
  onNeedsHumanReview: (focusId: string) => FocusToolDeps["onNeedsHumanReview"]
  onBudgetExceeded: (focusId: string) => FocusToolDeps["onBudgetExceeded"]
}

export function createFocusToolGuards(deps: FocusToolGuardDeps): FocusToolGuards {
  const recordOf = (focusId: string): ActorFocusRecord => {
    const record = getActorFocus(deps.db, focusId)
    if (record === undefined) throw new Error(`focus ${focusId} not found`)
    return record
  }
  return {
    onAskUser: (focusId) => async (input) => {
      const record = recordOf(focusId)
      const reply = await resolveFocusQuestion(deps.db, deps.createQuestion, focusId, input)
      const transition = deps.applyTransition(record, "waiting_human", {
        actor: "focus_agent",
        questionId: reply.questionId,
        why: input.question,
        stageSummary: input.question,
        blockedBy: [{ kind: "user", id: reply.questionId, note: input.question }],
      })
      if (!transition.ok) throw new Error(transition.error)
      await deps.hibernate(focusId)
      deps.notice("waiting_human", focusId, `focus ${focusId} waiting_human: ${input.question}`, reply.questionId)
      return reply
    },
    onVerifiedDone: (focusId) => async (input) => {
      const record = recordOf(focusId)
      const evidence = [...new Set([...record.evidence, ...input.evidence])]
      const transition = deps.applyTransition(record, "done", {
        actor: "system",
        checksPassed: true,
        evidence,
        stageSummary: input.summary,
        deliverable: input.deliverable,
        blockedBy: null,
      })
      if (!transition.ok) throw new Error(transition.error)
      await deps.hibernate(focusId)
      deps.notice("done", focusId, `focus ${focusId} done: ${input.summary}`)
    },
    onNeedsHumanReview: (focusId) => async (input) => {
      const record = recordOf(focusId)
      const reply = await resolveFocusQuestion(deps.db, deps.createQuestion, focusId, {
        question: input.reason,
        options: ["确认完成", "继续补充"],
      })
      const transition = deps.applyTransition(record, "waiting_human", {
        actor: "system",
        questionId: reply.questionId,
        reason: input.reason,
        why: input.reason,
        stageSummary: input.summary,
        deliverable: input.deliverable,
        blockedBy: [{ kind: "user", id: reply.questionId, note: input.reason }],
      })
      if (!transition.ok) throw new Error(transition.error)
      await deps.hibernate(focusId)
      deps.notice("waiting_human", focusId, `focus ${focusId} waiting_human: ${input.reason}`, reply.questionId)
    },
    onBudgetExceeded: (focusId) => async (verdict) => {
      const record = recordOf(focusId)
      const reason = verdict.reason ?? `budget exceeded (${verdict.scope ?? "unknown"})`
      const transition = deps.applyTransition(record, "waiting_human", {
        actor: "system",
        reason,
        why: reason,
        stageSummary: reason,
      })
      if (!transition.ok) throw new Error(transition.error)
      await deps.hibernate(focusId)
      deps.notice("budget_exceeded", focusId, `focus ${focusId} budget exceeded: ${reason}`)
    },
  }
}
