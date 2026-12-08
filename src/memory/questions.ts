import type { DatabaseSync } from "node:sqlite"
import { oneLine } from "../shared/strings.ts"
import { focusKeySlug } from "./focus-key.ts"
import { normalizeMemoryText } from "./memory-text.ts"

export const QUESTION_OPEN = "open"

export const QUESTION_ANSWERED = "answered"

export const QUESTION_WITHDRAWN = "withdrawn"

export const QUESTION_STATUSES = [QUESTION_OPEN, QUESTION_ANSWERED, QUESTION_WITHDRAWN] as const

export type QuestionStatus = (typeof QUESTION_STATUSES)[number]

export const QUESTION_TEXT_MAX = 400

export const QUESTION_ANSWER_MAX = 4000

export const QUESTION_OPTION_MAX = 120

export const QUESTION_OPTIONS_MAX = 6

export const QUESTION_NOTE_MAX = 80

export const QUESTION_KEY_MAX = 60

export const QUESTION_FOCUS_TEXT_MAX = 120

export const QUESTION_FOCUS_TITLE = "问句待答"

export const QUESTION_FOCUS_ACCEPT = "用户在面板上回答或关闭这条问句"

export const WITHDRAWN_QUESTION_FOCUS_REASON = "用户在面板上关掉了问句，没有回答"

export const SETTLED_QUESTION_ANSWER = "票已收成 done：答案在面板之外给出"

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

export function ensureQuestionsTable(db: DatabaseSync): void {
  db.exec(QUESTIONS_DDL)
  const columns = db.prepare("PRAGMA table_info(questions)").all() as Array<Record<string, unknown>>
  const existing = new Set(columns.map((row) => String(row.name ?? "")))
  if (!existing.has("dedupe_key")) db.exec("ALTER TABLE questions ADD COLUMN dedupe_key TEXT")
}

export function newQuestionId(now: Date = new Date()): string {
  const stamp = Math.max(0, now.getTime()).toString(36)
  const random = Math.floor(Math.random() * 36 ** 4)
    .toString(36)
    .padStart(4, "0")
  return `ask-${stamp}-${random}`
}

export function createQuestion(db: DatabaseSync, input: CreateQuestionInput): Question {
  const now = input.now ?? new Date()
  const text = clip(input.text, QUESTION_TEXT_MAX)
  if (text === "") throw new Error("a question needs text")
  const options = (input.options ?? []).map((option) => clip(option, QUESTION_OPTION_MAX)).filter((option) => option !== "")
  const id = newQuestionId(now)
  db.prepare(
    "INSERT INTO questions(id, text, options, focus_id, dedupe_key, seq, asked_at, status, answer, closed_at, closed_reason) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL)",
  ).run(
    id,
    text,
    options.length === 0 ? null : JSON.stringify(options.slice(0, QUESTION_OPTIONS_MAX)),
    input.focusId === undefined ? null : input.focusId,
    questionSlug(input.key ?? "") || null,
    input.seq === undefined ? null : Math.trunc(input.seq),
    now.toISOString(),
    QUESTION_OPEN,
  )
  const created = getQuestion(db, id)
  if (created === undefined) throw new Error(`question ${id} vanished after insert`)
  return created
}

export function getQuestion(db: DatabaseSync, id: string): Question | undefined {
  const row = db.prepare("SELECT * FROM questions WHERE id = ?").get(id) as Record<string, unknown> | undefined
  return row === undefined ? undefined : mapQuestion(row)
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
  return rows.map(mapQuestion)
}

export function openQuestions(db: DatabaseSync): Question[] {
  return listQuestions(db, { status: QUESTION_OPEN })
}

export function questionKey(text: string): string {
  return normalizeMemoryText(text).replace(/[?？]+$/u, "")
}

export function questionSlug(key: string): string {
  return focusKeySlug(key).slice(0, QUESTION_KEY_MAX)
}

export function findOpenQuestionByKey(db: DatabaseSync, key: string): Question | undefined {
  const wanted = questionSlug(key)
  if (wanted === "") return undefined
  return openQuestions(db).find((question) => question.key === wanted)
}

export function findOpenQuestionOnFocus(db: DatabaseSync, focusId: string): Question | undefined {
  return openQuestions(db).find((question) => question.focusId === focusId)
}

export function findOpenQuestion(db: DatabaseSync, text: string): Question | undefined {
  const wanted = questionKey(text)
  if (wanted === "") return undefined
  return openQuestions(db).find((question) => questionKey(question.text) === wanted)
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

export function formatClosedMessage(question: Question): string {
  return `[面板] 你关掉了问句 ${question.id}，没有回答，那件事已停止\n\n问题：${question.text}`
}

export function openQuestionCount(db: DatabaseSync): number {
  const row = db.prepare("SELECT count(*) AS n FROM questions WHERE status = ?").get(QUESTION_OPEN) as
    | Record<string, unknown>
    | undefined
  const value = Number(row?.n)
  return Number.isFinite(value) ? Math.trunc(value) : 0
}

export function answerQuestion(db: DatabaseSync, input: AnswerQuestionInput): Question | undefined {
  const answer = clip(input.answer, QUESTION_ANSWER_MAX)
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
    .run(QUESTION_WITHDRAWN, now.toISOString(), clip(input.reason, QUESTION_NOTE_MAX), input.id, QUESTION_OPEN)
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

export function questionNote(question: Question): string {
  return clip(oneLine(question.text), QUESTION_NOTE_MAX)
}

export function formatAnswerMessage(question: Question, answer: string): string {
  const options = question.options.length === 0 ? "" : ` [${question.options.join(" / ")}]`
  return `回复问句 ${question.id}：${clip(answer, QUESTION_ANSWER_MAX)}\n\n问题：${question.text}${options}`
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

function mapQuestion(row: Record<string, unknown>): Question {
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

function clip(text: string, max: number): string {
  const trimmed = String(text ?? "").trim()
  return trimmed.length <= max ? trimmed : `${trimmed.slice(0, Math.max(0, max - 1))}…`
}
