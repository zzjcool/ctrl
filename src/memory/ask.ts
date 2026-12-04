import type { DatabaseSync } from "node:sqlite"
import type { ToolSpec } from "../engine/durable.ts"
import { getFocus, transitionFocus } from "./focus.ts"
import type { BlockedRef, FocusItem } from "./focus.ts"
import { createQuestion, questionNote, QUESTION_OPTIONS_MAX, QUESTION_TEXT_MAX } from "./questions.ts"
import type { Question } from "./questions.ts"

export interface AskToolOptions {
  db: DatabaseSync | undefined
  lastSeq?: () => number | undefined
  onQuestionsChange?: () => void
  onQuestionAsked?: (question: Question) => void
}

export const ASK_USER_TOOL_NAME = "ask_user"

export function createAskTool(opts: AskToolOptions): ToolSpec {
  return {
    name: ASK_USER_TOOL_NAME,
    description:
      "Put a decision you need from the human into their inbox, instead of asking in chat and hoping they see it. " +
      "Use it when the next step depends on their answer: which direction to take, whether to spend something, " +
      "whether a change may land. The question becomes an item the human answers from the inbox; the answer comes " +
      "back to you as a user message starting with `回复问句 <id>：`. " +
      "Pass `focus_id` when a focus item must wait for the answer: that item becomes blocked on this question and " +
      "returns to open by itself the moment the question is answered, so nothing has to be undone by hand. " +
      "The question is delivered either way; `focus_id` is what holds that work until the answer. " +
      "Give `options` when the answer is a choice, so it can be answered with one tap. " +
      "Do not ask about something you can undo; ask about what you cannot undo or what costs money.",
    parameters: {
      type: "object",
      properties: {
        question: {
          type: "string",
          description: `The decision, in one or two sentences (max ${QUESTION_TEXT_MAX} characters).`,
        },
        options: {
          type: "array",
          maxItems: QUESTION_OPTIONS_MAX,
          items: { type: "string" },
          description: `Up to ${QUESTION_OPTIONS_MAX} short answers the human can pick from. Omit when the answer is free-form.`,
        },
        focus_id: {
          type: "string",
          description: "Id of the focus item that must wait for this answer.",
        },
      },
      required: ["question"],
      additionalProperties: false,
    },
    async execute(args) {
      const db = opts.db
      if (db === undefined) return { ok: false, output: "ask_user is unavailable: the memory database is not open" }
      const text = typeof args.question === "string" ? args.question.trim() : ""
      if (text === "") return { ok: false, output: "ask_user needs a question" }
      const options = Array.isArray(args.options) ? args.options.map((option) => String(option ?? "")) : []
      const focusId = typeof args.focus_id === "string" && args.focus_id.trim() !== "" ? args.focus_id.trim() : undefined
      if (focusId !== undefined && getFocus(db, focusId) === undefined) {
        return { ok: false, output: `ask_user failed: focus ${focusId} does not exist` }
      }
      let question: Question
      try {
        const seq = opts.lastSeq?.()
        question = createQuestion(db, {
          text,
          options,
          ...(focusId === undefined ? {} : { focusId }),
          ...(seq === undefined ? {} : { seq }),
        })
      } catch (error) {
        return { ok: false, output: `ask_user failed: ${error instanceof Error ? error.message : String(error)}` }
      }
      const focus = focusId === undefined ? undefined : getFocus(db, focusId)
      const blocked = focus === undefined ? undefined : blockFocus(db, focus, question)
      opts.onQuestionsChange?.()
      try {
        opts.onQuestionAsked?.(question)
      } catch {}
      const note = questionNote(question)
      if (blocked !== undefined) {
        return {
          ok: true,
          output:
            `已在收件箱里问一句 ${question.id}：${note}\n` +
            `focus ${blocked.id} 变成 blocked，等这句回答。人回答后你会收到「回复问句 ${question.id}：…」，` +
            `那个 focus 自己回到 open；在那之前它不会被派出去。`,
        }
      }
      return {
        ok: true,
        output:
          `已在收件箱里问一句 ${question.id}：${note}\n` +
          (focus === undefined
            ? `没有挂 focus，所以不拦住任何工作；人回答后你会收到「回复问句 ${question.id}：…」。`
            : `focus ${focus.id} 已经结束或不允许挂等待，所以没有拦它；人回答后你会收到「回复问句 ${question.id}：…」。`),
      }
    },
  }
}

function blockFocus(db: DatabaseSync, focus: FocusItem, question: Question): FocusItem | undefined {
  if (focus.state === "done" || focus.state === "dropped") return undefined
  const ref: BlockedRef = { kind: "user", id: question.id, note: questionNote(question) }
  const refs = (focus.blockedBy ?? []).filter((existing) => !(existing.kind === "user" && existing.id === question.id))
  refs.push(ref)
  try {
    return transitionFocus(db, { id: focus.id, state: "blocked", blockedBy: refs, source: "agent" })
  } catch {
    return undefined
  }
}
