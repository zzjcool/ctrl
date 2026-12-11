import {
  QUESTION_ANSWERED,
  QUESTION_OPEN,
  QUESTION_WITHDRAWN,
  QUESTIONS_DDL,
  clipQuestionAnswer,
  clipQuestionReason,
  openQuestionByKey,
  openQuestionByText,
  openQuestionOnFocus,
  questionDraft,
  questionFromRow,
} from "../kernel/ask/questions.ts"
import type {
  AnswerQuestionInput,
  CreateQuestionInput,
  ListQuestionsOptions,
  Question,
  WithdrawQuestionInput,
} from "../kernel/ask/questions.ts"
import {
  answerQuestionRow,
  countQuestionRowsByStatus,
  ensureQuestionsTable as ensureQuestionsTableIn,
  insertQuestionRow,
  listQuestionRows,
  readQuestionRow,
  readQuestionStatus,
  updateQuestionFocusRow,
  withdrawQuestionRow,
} from "./store-ask.ts"
import type { MemoryDb } from "./store-sqlite.ts"

export {
  QUESTION_ANSWERED,
  QUESTION_ANSWER_MAX,
  QUESTION_FOCUS_ACCEPT,
  QUESTION_FOCUS_TEXT_MAX,
  QUESTION_FOCUS_TITLE,
  QUESTION_KEY_MAX,
  QUESTION_NOTE_MAX,
  QUESTION_OPEN,
  QUESTION_OPTIONS_MAX,
  QUESTION_OPTION_MAX,
  QUESTION_STATUSES,
  QUESTION_TEXT_MAX,
  QUESTION_WITHDRAWN,
  QUESTIONS_DDL,
  SETTLED_QUESTION_ANSWER,
  WITHDRAWN_QUESTION_FOCUS_REASON,
  formatAnswerMessage,
  formatClosedMessage,
  newQuestionId,
  parseQuestionOptions,
  questionKey,
  questionNote,
  questionSlug,
} from "../kernel/ask/questions.ts"
export type {
  AnswerQuestionInput,
  CreateQuestionInput,
  ListQuestionsOptions,
  Question,
  QuestionDraft,
  QuestionStatus,
  WithdrawQuestionInput,
} from "../kernel/ask/questions.ts"

export function ensureQuestionsTable(db: MemoryDb): void {
  ensureQuestionsTableIn(db)
}

export function createQuestion(db: MemoryDb, input: CreateQuestionInput): Question {
  const draft = questionDraft(input, input.now ?? new Date())
  insertQuestionRow(db, {
    id: draft.id,
    text: draft.text,
    options: draft.options,
    focusId: draft.focusId,
    key: draft.key,
    seq: draft.seq,
    askedAt: draft.askedAt,
    status: QUESTION_OPEN,
  })
  const created = getQuestion(db, draft.id)
  if (created === undefined) throw new Error(`question ${draft.id} vanished after insert`)
  return created
}

export function getQuestion(db: MemoryDb, id: string): Question | undefined {
  const row = readQuestionRow(db, id)
  return row === undefined ? undefined : questionFromRow(row)
}

export function listQuestions(db: MemoryDb, opts: ListQuestionsOptions = {}): Question[] {
  const rows = listQuestionRows(db, {
    ...(opts.status === undefined ? {} : { status: opts.status }),
    ...(opts.focusId === undefined ? {} : { focusId: opts.focusId }),
    ...(opts.limit === undefined ? {} : { limit: opts.limit }),
  })
  return rows.map(questionFromRow)
}

export function openQuestions(db: MemoryDb): Question[] {
  return listQuestions(db, { status: QUESTION_OPEN })
}

export function findOpenQuestionByKey(db: MemoryDb, key: string): Question | undefined {
  return openQuestionByKey(openQuestions(db), key)
}

export function findOpenQuestionOnFocus(db: MemoryDb, focusId: string): Question | undefined {
  return openQuestionOnFocus(openQuestions(db), focusId)
}

export function findOpenQuestion(db: MemoryDb, text: string): Question | undefined {
  return openQuestionByText(openQuestions(db), text)
}

export function closeQuestionsForFocus(db: MemoryDb, focusId: string, reason: string): string[] {
  const closed: string[] = []
  for (const question of openQuestions(db)) {
    if (question.focusId !== focusId) continue
    if (withdrawQuestion(db, { id: question.id, reason }) === undefined) continue
    closed.push(question.id)
  }
  return closed
}

export function settleQuestionsForFocus(db: MemoryDb, focusId: string, answer: string): string[] {
  const settled: string[] = []
  for (const question of openQuestions(db)) {
    if (question.focusId !== focusId) continue
    if (answerQuestion(db, { id: question.id, answer }) === undefined) continue
    settled.push(question.id)
  }
  return settled
}

export function openQuestionCount(db: MemoryDb): number {
  return countQuestionRowsByStatus(db, QUESTION_OPEN)
}

export function answerQuestion(db: MemoryDb, input: AnswerQuestionInput): Question | undefined {
  const answer = clipQuestionAnswer(input.answer)
  if (answer === "") return undefined
  const now = input.now ?? new Date()
  const changed = answerQuestionRow(db, {
    id: input.id,
    fromStatus: QUESTION_OPEN,
    status: QUESTION_ANSWERED,
    answer,
    closedAt: now.toISOString(),
  })
  if (changed === 0) return undefined
  return getQuestion(db, input.id)
}

export function withdrawQuestion(db: MemoryDb, input: WithdrawQuestionInput): Question | undefined {
  const now = input.now ?? new Date()
  const changed = withdrawQuestionRow(db, {
    id: input.id,
    fromStatus: QUESTION_OPEN,
    status: QUESTION_WITHDRAWN,
    closedAt: now.toISOString(),
    reason: clipQuestionReason(input.reason),
  })
  if (changed === 0) return undefined
  return getQuestion(db, input.id)
}

export function setQuestionFocus(db: MemoryDb, id: string, focusId: string): Question | undefined {
  if (updateQuestionFocusRow(db, id, focusId) === 0) return undefined
  return getQuestion(db, id)
}

export function questionAnswered(db: MemoryDb, id: string): boolean {
  return readQuestionStatus(db, id) === QUESTION_ANSWERED
}
