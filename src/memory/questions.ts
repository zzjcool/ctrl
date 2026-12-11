import type { DatabaseSync } from "node:sqlite"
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

export function ensureQuestionsTable(db: DatabaseSync): void {
  db.exec(QUESTIONS_DDL)
  const columns = db.prepare("PRAGMA table_info(questions)").all() as Array<Record<string, unknown>>
  const existing = new Set(columns.map((row) => String(row.name ?? "")))
  if (!existing.has("dedupe_key")) db.exec("ALTER TABLE questions ADD COLUMN dedupe_key TEXT")
}

export function createQuestion(db: DatabaseSync, input: CreateQuestionInput): Question {
  const draft = questionDraft(input, input.now ?? new Date())
  db.prepare(
    "INSERT INTO questions(id, text, options, focus_id, dedupe_key, seq, asked_at, status, answer, closed_at, closed_reason) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL)",
  ).run(draft.id, draft.text, draft.options, draft.focusId, draft.key, draft.seq, draft.askedAt, QUESTION_OPEN)
  const created = getQuestion(db, draft.id)
  if (created === undefined) throw new Error(`question ${draft.id} vanished after insert`)
  return created
}

export function getQuestion(db: DatabaseSync, id: string): Question | undefined {
  const row = db.prepare("SELECT * FROM questions WHERE id = ?").get(id) as Record<string, unknown> | undefined
  return row === undefined ? undefined : questionFromRow(row)
}

export function listQuestions(db: DatabaseSync, opts: ListQuestionsOptions = {}): Question[] {
  const where: string[] = []
  const params: Array<string | number> = []
  if (opts.status !== undefined) {
    where.push("status = ?")
    params.push(opts.status)
  }
  if (opts.focusId !== undefined) {
    where.push("focus_id = ?")
    params.push(opts.focusId)
  }
  const sql =
    "SELECT * FROM questions" +
    (where.length === 0 ? "" : ` WHERE ${where.join(" AND ")}`) +
    " ORDER BY asked_at DESC, rowid DESC" +
    (opts.limit !== undefined && opts.limit > 0 ? ` LIMIT ${Math.trunc(opts.limit)}` : "")
  const rows = db.prepare(sql).all(...params) as Array<Record<string, unknown>>
  return rows.map(questionFromRow)
}

export function openQuestions(db: DatabaseSync): Question[] {
  return listQuestions(db, { status: QUESTION_OPEN })
}

export function findOpenQuestionByKey(db: DatabaseSync, key: string): Question | undefined {
  return openQuestionByKey(openQuestions(db), key)
}

export function findOpenQuestionOnFocus(db: DatabaseSync, focusId: string): Question | undefined {
  return openQuestionOnFocus(openQuestions(db), focusId)
}

export function findOpenQuestion(db: DatabaseSync, text: string): Question | undefined {
  return openQuestionByText(openQuestions(db), text)
}

export function closeQuestionsForFocus(db: DatabaseSync, focusId: string, reason: string): string[] {
  const closed: string[] = []
  for (const question of openQuestions(db)) {
    if (question.focusId !== focusId) continue
    if (withdrawQuestion(db, { id: question.id, reason }) === undefined) continue
    closed.push(question.id)
  }
  return closed
}

export function settleQuestionsForFocus(db: DatabaseSync, focusId: string, answer: string): string[] {
  const settled: string[] = []
  for (const question of openQuestions(db)) {
    if (question.focusId !== focusId) continue
    if (answerQuestion(db, { id: question.id, answer }) === undefined) continue
    settled.push(question.id)
  }
  return settled
}

export function openQuestionCount(db: DatabaseSync): number {
  const row = db.prepare("SELECT count(*) AS n FROM questions WHERE status = ?").get(QUESTION_OPEN) as
    | Record<string, unknown>
    | undefined
  const value = Number(row?.n)
  return Number.isFinite(value) ? Math.trunc(value) : 0
}

export function answerQuestion(db: DatabaseSync, input: AnswerQuestionInput): Question | undefined {
  const answer = clipQuestionAnswer(input.answer)
  if (answer === "") return undefined
  const now = input.now ?? new Date()
  const changed = db
    .prepare("UPDATE questions SET status = ?, answer = ?, closed_at = ?, closed_reason = NULL WHERE id = ? AND status = ?")
    .run(QUESTION_ANSWERED, answer, now.toISOString(), input.id, QUESTION_OPEN)
  if (Number(changed.changes ?? 0) === 0) return undefined
  return getQuestion(db, input.id)
}

export function withdrawQuestion(db: DatabaseSync, input: WithdrawQuestionInput): Question | undefined {
  const now = input.now ?? new Date()
  const changed = db
    .prepare("UPDATE questions SET status = ?, closed_at = ?, closed_reason = ? WHERE id = ? AND status = ?")
    .run(QUESTION_WITHDRAWN, now.toISOString(), clipQuestionReason(input.reason), input.id, QUESTION_OPEN)
  if (Number(changed.changes ?? 0) === 0) return undefined
  return getQuestion(db, input.id)
}

export function setQuestionFocus(db: DatabaseSync, id: string, focusId: string): Question | undefined {
  const changed = db.prepare("UPDATE questions SET focus_id = ? WHERE id = ?").run(focusId, id)
  if (Number(changed.changes ?? 0) === 0) return undefined
  return getQuestion(db, id)
}

export function questionAnswered(db: DatabaseSync, id: string): boolean {
  const row = db.prepare("SELECT status FROM questions WHERE id = ?").get(id) as Record<string, unknown> | undefined
  if (row === undefined) return false
  return String(row.status ?? "") === QUESTION_ANSWERED
}
