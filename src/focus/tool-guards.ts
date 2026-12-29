import { getActorFocus } from "../memory/focus-actor-ledger.ts"
import { listQuestions } from "../memory/questions.ts"
import type { ActorFocusRecord } from "../memory/focus-actor-ledger.ts"
import type { MemoryDb } from "../memory/store-sqlite.ts"
import type { ActorFocusState } from "../kernel/focus/actor-state.ts"
import type { FocusToolDeps } from "./tools.ts"
import type { FocusNoticeKind, TransitionOptions } from "./service-helpers.ts"
import { resolveFocusQuestion } from "./service-helpers.ts"

interface FocusToolGuardDeps {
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
        reason: null,
        why: null,
      })
      if (!transition.ok) throw new Error(transition.error)
      await deps.hibernate(focusId)
      deps.notice("done", focusId, `focus ${focusId} done: ${input.summary}`)
    },
    onBudgetExceeded: (focusId) => async (verdict) => {
      const record = recordOf(focusId)
      const reason = verdict.reason ?? `budget exceeded (${verdict.scope ?? "unknown"})`
      const open = listQuestions(deps.db, { focusId, status: "open" })
      const question = open[0]
      if (question !== undefined) {
        const transition = deps.applyTransition(record, "waiting_human", {
          actor: "system",
          questionId: question.id,
          reason,
          why: reason,
          stageSummary: reason,
          blockedBy: [{ kind: "user", id: question.id, note: question.text }],
        })
        if (!transition.ok) throw new Error(transition.error)
        await deps.hibernate(focusId)
        deps.notice("waiting_human", focusId, reason, question.id)
        return
      }
      const transition = deps.applyTransition(record, "stopped", {
        actor: "system",
        reason,
        why: reason,
        stageSummary: reason,
        blockedBy: null,
      })
      if (!transition.ok) throw new Error(transition.error)
      await deps.hibernate(focusId)
      deps.notice("budget_exceeded", focusId, `focus ${focusId} budget exceeded: ${reason}`)
    },
  }
}
