import type { JsonSchema, ToolResult, ToolSpec } from "../engine/durable.ts"
import { QUESTION_ANSWER_LIMIT, QUESTION_ANSWER_MAX, QUESTION_ANSWER_MAX_HARD } from "../kernel/ask/questions.ts"
import { limitExceededMessage } from "../shared/limits.ts"
import type { FocusItem } from "../kernel/focus/types.ts"
import { errorMessage, oneLine } from "../shared/strings.ts"
import type { BlockedRef } from "./focus.ts"
import { getFocus, transitionFocus } from "./focus.ts"
import { unsettledFocus } from "./focus-read.ts"
import { answerQuestion, findOpenQuestionOnFocus, getQuestion, openQuestions } from "./questions.ts"
import type { Question } from "./questions.ts"
import type { MemoryDb } from "./store-ask.ts"

const ANSWER_QUESTION_TOOL = "answer_question"

const MAX_ANSWER_EVIDENCE = 160

interface FocusWakeResult {
  ok: boolean
  error?: string
}

interface AnswerQuestionOptions {
  db: MemoryDb | undefined
  onQuestionsChange?: () => void
  onFocusChange?: (id: string) => void
  wakeFocus?: (focusId: string, questionId: string, answer: string) => Promise<FocusWakeResult> | FocusWakeResult
}

const ANSWER_QUESTION_DESCRIPTION =
  "Settle a question of yours that the human answered in chat, so the work it was holding starts again. " +
  "`answer` is what they said; `question_id` names the question and is the precise way in. " +
  "`focus_id` names the item instead, and the open question on that item is the one settled. " +
  "`question_id` takes precedence when both ids are passed; with neither id it lists the open questions and does not need `answer`. " +
  `\`answer\` is required when settling (question_id or focus_id), non-empty and at most ${QUESTION_ANSWER_MAX} characters (oversized answers are rejected with a fix hint, never truncated). ` +
  "Settling closes the question and releases what waited for it: a plain item blocked on the answer returns to open, " +
  "and a decision item opened for the question alone lands done. The scheduler is nudged at once, so the released " +
  "work does not sit until the next tick. Use ask_user when the decision is still open; use this once the human has " +
  "spoken."

const ANSWER_QUESTION_PARAMETERS: JsonSchema = {
  type: "object",
  properties: {
    question_id: { type: "string", description: "Id of the question to settle, as ask_user returned it (takes precedence over focus_id); required with answer unless focus_id is given." },
    focus_id: {
      type: "string",
      description: "Id of the focus item whose open question should be settled, when the id is not at hand; only its first open question is settled. Required with answer unless question_id is given; pass neither to list open questions.",
    },
    answer: {
      type: "string",
      description: `What the human answered, in their own words; required when question_id or focus_id is given, 1–${QUESTION_ANSWER_MAX} Unicode characters (over ${QUESTION_ANSWER_MAX} rejected with a fix hint). Omit when listing open questions.`,
    },
  },
  required: [],
  additionalProperties: false,
}

export function createAnswerQuestionTool(opts: AnswerQuestionOptions): ToolSpec {
  return {
    name: ANSWER_QUESTION_TOOL,
    description: ANSWER_QUESTION_DESCRIPTION,
    parameters: ANSWER_QUESTION_PARAMETERS,
    async execute(args): Promise<ToolResult> {
      const db = opts.db
      if (db === undefined) return { ok: true, output: "answer_question is unavailable: the memory database is not open" }
      const questionIdArg = textArg(args.question_id)
      const focusIdArg = textArg(args.focus_id)
      if (questionIdArg === "" && focusIdArg === "") {
        const listed = locate(db, "", "")
        return { ok: true, output: typeof listed === "string" ? listed : "answer_question needs question_id or focus_id" }
      }
      const answer = textArg(args.answer)
      if (answer === "") {
        return { ok: false, output: "answer_question requires a non-empty answer when question_id or focus_id is given; 请补充回答文本，如 answer:\"采用方案 A\"" }
      }
      const answerLength = Array.from(answer).length
      if (answerLength > QUESTION_ANSWER_MAX_HARD) {
        return {
          ok: false,
          output: limitExceededMessage({
            prefix: "answer_question: ",
            label: "answer",
            current: answerLength,
            spec: QUESTION_ANSWER_LIMIT,
            kind: "char",
            fix: `请压缩到 ≤${QUESTION_ANSWER_MAX} 字（容错上限 ${QUESTION_ANSWER_MAX_HARD} 字；保留结论和关键证据，长说明写入文件或后续消息）`,
          }),
        }
      }
      const located = locate(db, questionIdArg, focusIdArg)
      if (typeof located === "string") return { ok: true, output: located }
      const woken = await wakeFocusFirst(opts, db, located, answer)
      if (woken !== undefined) return { ok: true, output: woken }
      let settled: Question | undefined
      try {
        settled = answerQuestion(db, { id: located.id, answer })
      } catch (error) {
        return { ok: true, output: `answer_question failed: ${errorMessage(error)}` }
      }
      if (settled === undefined) return { ok: true, output: `问句 ${located.id} 已经不开放了：它可能刚刚被回答或撤回` }
      const released = releaseFocus(db, settled, answer)
      notify(opts, settled.focusId)
      return { ok: true, output: settledReply(settled, answer, released) }
    },
  }
}

async function wakeFocusFirst(
  opts: AnswerQuestionOptions,
  db: MemoryDb,
  question: Question,
  answer: string,
): Promise<string | undefined> {
  const focusId = question.focusId
  if (opts.wakeFocus === undefined || focusId === undefined) return undefined
  let result: FocusWakeResult
  try {
    result = await opts.wakeFocus(focusId, question.id, answer)
  } catch (error) {
    result = { ok: false, error: errorMessage(error) }
  }
  if (result.ok) {
    notify(opts, focusId)
    return settledReply(question, answer, `focus ${focusId} 已唤醒`)
  }
  const current = getQuestion(db, question.id)
  if (current !== undefined && current.status !== "open") {
    return `answer_question failed: ${result.error ?? "focus actor wake failed"}`
  }
  return undefined
}

function locate(db: MemoryDb, questionId: string, focusId: string): Question | string {
  if (questionId !== "") {
    const question = getQuestion(db, questionId)
    if (question === undefined) return `answer_question failed: no question ${questionId}`
    if (question.status !== "open") return `问句 ${questionId} 已经是 ${question.status}，不能再回答`
    return question
  }
  if (focusId !== "") {
    const question = findOpenQuestionOnFocus(db, focusId)
    if (question !== undefined) return question
    return `answer_question failed: focus ${focusId} 没有等回答的问句`
  }
  const open = openQuestions(db)
  if (open.length === 0) return "answer_question failed: 现在没有等回答的问句"
  const listed = open.slice(0, 8).map((question) => `${question.id}: ${oneLine(question.text).slice(0, 80)}`)
  return `answer_question needs question_id or focus_id; 开着的问句有 ${open.length} 条：\n${listed.join("\n")}`
}

function releaseFocus(db: MemoryDb, question: Question, answer: string): string {
  const item = focusOfQuestion(db, question)
  if (item === undefined) return "没有挂着的 focus"
  if (item.state !== "blocked") return `focus ${item.id} 现在是 ${item.state}，没有拦着`
  const refs = item.blockedBy ?? []
  const evidence = [...(item.evidence ?? []), answerEvidence(question, answer)]
  if (item.kind === "decision") {
    const done = transitionFocus(db, {
      id: item.id,
      state: "done",
      evidence,
      system: true,
      systemKind: "question-answer",
      systemReason: "the question this decision item waited for was answered",
    })
    return `focus ${done.id} 已收成 ${done.state}`
  }
  const remaining = refs.filter((ref) => !(ref.kind === "user" && ref.id === question.id))
  const next = transitionFocus(db, {
    id: item.id,
    state: remaining.length === 0 ? "open" : "blocked",
    blockedBy: remaining,
    evidence,
    system: true,
    systemKind: "question-answer",
    systemReason: "the question this item waited for was answered",
  })
  return `focus ${next.id} 已解锁（${next.state}）`
}

function answerEvidence(question: Question, answer: string): string {
  return `answered question ${question.id}: ${oneLine(answer).slice(0, MAX_ANSWER_EVIDENCE)}`
}

function focusOfQuestion(db: MemoryDb, question: Question): FocusItem | undefined {
  const named = question.focusId === undefined ? undefined : getFocus(db, question.focusId)
  if (named !== undefined) return named
  return unsettledFocus(db).find((item) => waitsOn(item, question.id))
}

function waitsOn(item: FocusItem, questionId: string): boolean {
  return (item.blockedBy ?? []).some((ref: BlockedRef) => ref.kind === "user" && ref.id === questionId)
}

function settledReply(question: Question, answer: string, released: string): string {
  const head = `已结算问句 ${question.id}：${oneLine(answer).slice(0, MAX_ANSWER_EVIDENCE)}`
  return `${head}\n${released}，已唤醒后台继续推进`
}

function notify(opts: AnswerQuestionOptions, focusId: string | undefined): void {
  try {
    opts.onQuestionsChange?.()
  } catch (error) {
    process.stderr.write(`ctrl: answer_question questions hook failed: ${errorMessage(error)}\n`)
  }
  if (focusId === undefined) return
  try {
    opts.onFocusChange?.(focusId)
  } catch (error) {
    process.stderr.write(`ctrl: answer_question focus hook failed: ${errorMessage(error)}\n`)
  }
}

function textArg(value: unknown): string {
  return typeof value === "string" ? value.trim() : ""
}
