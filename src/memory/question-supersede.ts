import type { Question } from "../kernel/ask/questions.ts"
import type { BlockedRef, FocusEvidence, FocusItem } from "../kernel/focus/types.ts"
import type { FocusSystemKind } from "../kernel/focus/state.ts"
import { errorMessage, oneLine } from "../shared/strings.ts"
import { transitionFocus } from "./focus.ts"
import { unsettledFocus } from "./focus-read.ts"
import { getQuestion, withdrawQuestion } from "./questions.ts"
import { supersedeOpenFocusRevisionRows } from "./store-focus.ts"
import type { MemoryDb } from "./store-ask.ts"

export const QUESTION_VOID_SYSTEM_KIND: FocusSystemKind = "question-void"

export const QUESTION_VOID_SYSTEM_REASON = "a new focus_amend instruction replaced the question this item waited for"

const EVIDENCE_SAID_MAX = 80

export interface SupersedeQuestionsInput {
  db: MemoryDb
  item: FocusItem
  revisionId: string
  now?: Date
}

export interface SupersedeQuestionsResult {
  item: FocusItem
  voided: Question[]
  dropped: string[]
}

export function supersedeQuestionsForAmend(input: SupersedeQuestionsInput): SupersedeQuestionsResult {
  const { db, item } = input
  const refs = item.blockedBy ?? []
  if (!refs.some(isQuestionRef)) return { item, voided: [], dropped: [] }
  const now = input.now ?? new Date()
  const evidence: FocusEvidence[] = [...(item.evidence ?? [])]
  const kept: BlockedRef[] = []
  const voided: Question[] = []
  const dropped: string[] = []
  for (const ref of refs) {
    const id = questionRefId(ref)
    if (id === undefined) {
      kept.push(ref)
      continue
    }
    const question = getQuestion(db, id)
    if (question === undefined) {
      dropped.push(id)
      evidence.push(`问句 ${id} 已不存在，已移出阻塞`)
      continue
    }
    if (question.status !== "open") {
      dropped.push(id)
      evidence.push(`问句 ${id} 已是 ${question.status}，已移出阻塞`)
      continue
    }
    const withdrawn = withdrawQuestion(db, { id, reason: voidReason(input.revisionId), now })
    if (withdrawn === undefined) {
      kept.push(ref)
      continue
    }
    voided.push(withdrawn)
    evidence.push(voidEvidence(withdrawn, input.revisionId))
  }
  if (voided.length === 0 && dropped.length === 0) return { item, voided, dropped }
  const released = releaseItem(db, item, kept, evidence, voided, input.revisionId, now)
  releaseOtherWaiters(db, item, voided, input.revisionId, now)
  return { item: released, voided, dropped }
}

function releaseItem(
  db: MemoryDb,
  item: FocusItem,
  kept: BlockedRef[],
  evidence: FocusEvidence[],
  voided: Question[],
  revisionId: string,
  now: Date,
): FocusItem {
  const systemReason = `${QUESTION_VOID_SYSTEM_REASON} (revision ${revisionId})`
  if (item.kind === "decision") {
    supersedeOpenFocusRevisionRows(db, item.id)
    return transitionFocus(db, {
      id: item.id,
      state: "done",
      evidence,
      now,
      system: true,
      systemKind: QUESTION_VOID_SYSTEM_KIND,
      systemReason,
    })
  }
  if (item.state !== "blocked") {
    return transitionFocus(db, {
      id: item.id,
      state: item.state,
      blockedBy: kept,
      evidence,
      now,
      system: true,
      systemKind: QUESTION_VOID_SYSTEM_KIND,
      systemReason,
    })
  }
  if (kept.length === 0) {
    return transitionFocus(db, {
      id: item.id,
      state: "open",
      blockedBy: [],
      evidence,
      clearWhy: true,
      now,
      system: true,
      systemKind: QUESTION_VOID_SYSTEM_KIND,
      systemReason,
    })
  }
  return transitionFocus(db, {
    id: item.id,
    state: "blocked",
    blockedBy: kept,
    evidence,
    why: remainingWhy(voided),
    now,
    system: true,
    systemKind: QUESTION_VOID_SYSTEM_KIND,
    systemReason,
  })
}

function releaseOtherWaiters(
  db: MemoryDb,
  amended: FocusItem,
  voided: Question[],
  revisionId: string,
  now: Date,
): void {
  if (voided.length === 0) return
  const asked = new Map(voided.map((question) => [question.id, question]))
  for (const waiter of unsettledFocus(db)) {
    if (waiter.id === amended.id) continue
    const refs = waiter.blockedBy ?? []
    const hits = refs.filter((ref) => {
      const id = questionRefId(ref)
      return id !== undefined && asked.has(id)
    })
    if (hits.length === 0) continue
    const kept = refs.filter((ref) => !hits.includes(ref))
    const matched = hits.flatMap((ref) => {
      const question = asked.get(questionRefId(ref) as string)
      return question === undefined ? [] : [question]
    })
    const evidence: FocusEvidence[] = [
      ...(waiter.evidence ?? []),
      ...matched.map((question) => voidEvidence(question, revisionId)),
    ]
    try {
      releaseItem(db, waiter, kept, evidence, matched, revisionId, now)
    } catch (error) {
      process.stderr.write(
        `ctrl: focus ${waiter.id} could not be released after ${revisionId}: ${errorMessage(error)}\n`,
      )
    }
  }
}

function isQuestionRef(ref: BlockedRef): boolean {
  return questionRefId(ref) !== undefined
}

function questionRefId(ref: BlockedRef): string | undefined {
  if (ref.kind !== "user") return undefined
  return typeof ref.id === "string" && ref.id !== "" ? ref.id : undefined
}

function voidReason(revisionId: string): string {
  return `被 focus_amend ${revisionId} 的新指令取代`
}

function voidEvidence(question: Question, revisionId: string): string {
  const said = oneLine(question.text).slice(0, EVIDENCE_SAID_MAX)
  const tail = said === "" ? "" : `（原问：${said}）`
  return `作废问句 ${question.id}：被 focus_amend ${revisionId} 取代${tail}`
}

function remainingWhy(voided: Question[]): string {
  return `等答问句 ${voided.map((question) => question.id).join("、")} 已被新指令取代，其余依赖未到`
}
