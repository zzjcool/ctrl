import { charLimit, countLimit } from "../limits.ts"
import { focusKeySlug } from "../focus/rules.ts"
import { clipText, normalizeMemoryText, oneLine } from "../text.ts"

export const QUESTION_OPEN = "open"

export const QUESTION_ANSWERED = "answered"

export const QUESTION_WITHDRAWN = "withdrawn"

export const QUESTION_STATUSES = [QUESTION_OPEN, QUESTION_ANSWERED, QUESTION_WITHDRAWN] as const

export type QuestionStatus = (typeof QUESTION_STATUSES)[number]

export const QUESTION_TEXT_MAX = 2000

export const QUESTION_TEXT_LIMIT = charLimit(QUESTION_TEXT_MAX)

export const QUESTION_TEXT_MAX_HARD = QUESTION_TEXT_LIMIT.hard

export const QUESTION_ANSWER_MAX = 4000

export const QUESTION_ANSWER_LIMIT = charLimit(QUESTION_ANSWER_MAX)

export const QUESTION_ANSWER_MAX_HARD = QUESTION_ANSWER_LIMIT.hard

export const QUESTION_OPTION_MAX = 400

export const QUESTION_OPTION_LIMIT = charLimit(QUESTION_OPTION_MAX)

export const QUESTION_OPTION_MAX_HARD = QUESTION_OPTION_LIMIT.hard

export const QUESTION_OPTIONS_MAX = 6

export const QUESTION_OPTIONS_LIMIT = countLimit(QUESTION_OPTIONS_MAX)

export const QUESTION_OPTIONS_MAX_HARD = QUESTION_OPTIONS_LIMIT.hard

export const QUESTION_NOTE_MAX = 80

export const QUESTION_KEY_MAX = 60

export const QUESTION_KEY_LIMIT = charLimit(QUESTION_KEY_MAX)

export const QUESTION_KEY_MAX_HARD = QUESTION_KEY_LIMIT.hard

export const QUESTION_FOCUS_TEXT_MAX = 120

export const QUESTION_FOCUS_TITLE = "问句待答"

export const QUESTION_FOCUS_ACCEPT = "用户在面板上回答或关闭这条问句"

export const WITHDRAWN_QUESTION_FOCUS_REASON = "用户在面板上关掉了问句，没有回答"

export const SETTLED_QUESTION_ANSWER = "票已收成 done：答案在面板之外给出"

export const QUESTIONS_DDL = `
CREATE TABLE IF NOT EXISTS questions (
  id TEXT PRIMARY KEY,
  text TEXT NOT NULL,
  options TEXT,
  focus_id TEXT,
  dedupe_key TEXT,
  seq INTEGER,
  asked_at TEXT NOT NULL,
  status TEXT NOT NULL,
  answer TEXT,
  closed_at TEXT,
  closed_reason TEXT
);
CREATE INDEX IF NOT EXISTS questions_status ON questions(status);
CREATE INDEX IF NOT EXISTS questions_focus ON questions(focus_id);
`

export interface Question {
  id: string
  text: string
  options: string[]
  focusId: string | undefined
  key: string | undefined
  seq: number | undefined
  askedAt: string
  status: QuestionStatus
  answer: string | undefined
  closedAt: string | undefined
  closedReason: string | undefined
}

export interface CreateQuestionInput {
  text: string
  options?: string[]
  focusId?: string
  key?: string
  seq?: number
  now?: Date
}

export interface AnswerQuestionInput {
  id: string
  answer: string
  now?: Date
}

export interface WithdrawQuestionInput {
  id: string
  reason: string
  now?: Date
}

export interface ListQuestionsOptions {
  status?: QuestionStatus
  focusId?: string
  limit?: number
}

export interface QuestionDraft {
  id: string
  text: string
  options: string | null
  focusId: string | null
  key: string | null
  seq: number | null
  askedAt: string
}

export function newQuestionId(now: Date): string {
  const stamp = Math.max(0, now.getTime()).toString(36)
  const random = Math.floor(Math.random() * 36 ** 4)
    .toString(36)
    .padStart(4, "0")
  return `ask-${stamp}-${random}`
}

export function questionDraft(input: CreateQuestionInput, now: Date): QuestionDraft {
  const text = clipText(input.text, QUESTION_TEXT_MAX_HARD)
  if (text === "") throw new Error("a question needs text")
  const options = (input.options ?? []).map((option) => clipText(option, QUESTION_OPTION_MAX_HARD)).filter((option) => option !== "")
  return {
    id: newQuestionId(now),
    text,
    options: options.length === 0 ? null : JSON.stringify(options.slice(0, QUESTION_OPTIONS_MAX_HARD)),
    focusId: input.focusId === undefined ? null : input.focusId,
    key: questionSlug(input.key ?? "") || null,
    seq: input.seq === undefined ? null : Math.trunc(input.seq),
    askedAt: now.toISOString(),
  }
}

export function questionKey(text: string): string {
  return normalizeMemoryText(text).replace(/[?？]+$/u, "")
}

export function questionSlug(key: string): string {
  return focusKeySlug(key).slice(0, QUESTION_KEY_MAX_HARD)
}

export function openQuestionByKey(open: readonly Question[], key: string): Question | undefined {
  const wanted = questionSlug(key)
  if (wanted === "") return undefined
  return open.find((question) => question.key === wanted)
}

export function openQuestionOnFocus(open: readonly Question[], focusId: string): Question | undefined {
  return open.find((question) => question.focusId === focusId)
}

export function openQuestionByText(open: readonly Question[], text: string): Question | undefined {
  const wanted = questionKey(text)
  if (wanted === "") return undefined
  return open.find((question) => questionKey(question.text) === wanted)
}

export function questionNote(question: Question): string {
  return clipText(oneLine(question.text), QUESTION_NOTE_MAX)
}

export function clipQuestionAnswer(answer: string): string {
  return clipText(answer, QUESTION_ANSWER_MAX_HARD)
}

export function clipQuestionReason(reason: string): string {
  return clipText(reason, QUESTION_NOTE_MAX)
}

export function formatClosedMessage(question: Question): string {
  return `[面板] 你关掉了问句 ${question.id}，没有回答，那件事已停止\n\n问题：${question.text}`
}

export function formatAnswerMessage(question: Question, answer: string): string {
  const options = question.options.length === 0 ? "" : ` [${question.options.join(" / ")}]`
  return `回复问句 ${question.id}：${clipText(answer, QUESTION_ANSWER_MAX_HARD)}\n\n问题：${question.text}${options}`
}

export function parseQuestionOptions(value: unknown): string[] {
  if (Array.isArray(value)) return value.map((item) => String(item)).filter((item) => item.trim() !== "")
  if (typeof value === "string" && value.trim() !== "") {
    try {
      const parsed: unknown = JSON.parse(value)
      if (Array.isArray(parsed)) return parsed.map((item) => String(item)).filter((item) => item.trim() !== "")
    } catch {
      return []
    }
  }
  return []
}

export function questionFromRow(row: Record<string, unknown>): Question {
  const status = String(row.status ?? QUESTION_OPEN)
  const seq = Number(row.seq)
  const focusId = typeof row.focus_id === "string" && row.focus_id !== "" ? row.focus_id : undefined
  const answer = typeof row.answer === "string" && row.answer !== "" ? row.answer : undefined
  const closedAt = typeof row.closed_at === "string" && row.closed_at !== "" ? row.closed_at : undefined
  const closedReason = typeof row.closed_reason === "string" && row.closed_reason !== "" ? row.closed_reason : undefined
  const key = typeof row.dedupe_key === "string" && row.dedupe_key !== "" ? row.dedupe_key : undefined
  return {
    id: String(row.id ?? ""),
    text: String(row.text ?? ""),
    options: parseQuestionOptions(row.options),
    focusId,
    key,
    seq: Number.isFinite(seq) ? Math.trunc(seq) : undefined,
    askedAt: String(row.asked_at ?? ""),
    status: QUESTION_STATUSES.includes(status as QuestionStatus) ? (status as QuestionStatus) : QUESTION_OPEN,
    answer,
    closedAt,
    closedReason,
  }
}
