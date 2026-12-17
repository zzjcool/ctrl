import type { ToolSpec } from "../engine/durable.ts"
import {
  ASK_EMPTY_TEXT_OUTPUT,
  ASK_NO_DATABASE_OUTPUT,
  ASK_USER_TOOL_DESCRIPTION,
  ASK_USER_TOOL_NAME,
  alreadyAsked,
  askBlockedRefs,
  askDuplicate,
  askFailedOutput,
  askMissingFocusOutput,
  askRequest,
  askedOutput,
} from "../kernel/ask/ask.ts"
import { QUESTION_OPTIONS_MAX, QUESTION_TEXT_MAX, questionNote } from "../kernel/ask/questions.ts"
import type { Question } from "../kernel/ask/questions.ts"
import { getFocus, openQuestionTicket, transitionFocus } from "./focus.ts"
import type { FocusItem } from "./focus.ts"
import { createQuestion, findOpenQuestion, findOpenQuestionByKey, findOpenQuestionOnFocus, setQuestionFocus } from "./questions.ts"
import { errorMessage } from "../shared/strings.ts"
import type { MemoryDb } from "./store-ask.ts"
import { transaction } from "./store-focus.ts"

export { ASK_USER_TOOL_NAME } from "../kernel/ask/ask.ts"

export interface AskToolOptions {
  db: MemoryDb | undefined
  lastSeq?: () => number | undefined
  onQuestionsChange?: () => void
  onQuestionAsked?: (question: Question) => void
}

export function createAskTool(opts: AskToolOptions): ToolSpec {
  return {
    name: ASK_USER_TOOL_NAME,
    description: ASK_USER_TOOL_DESCRIPTION,
    parameters: {
      type: "object",
      properties: {
        question: {
          type: "string",
          description: `The decision for the human. Markdown (line breaks, lists, \`code\`) is rendered in the panel; keep it short (max ${QUESTION_TEXT_MAX} characters).`,
        },
        key: {
          type: "string",
          description: "Stable short name for what this question decides, e.g. rail-width-persist. Same key, same question.",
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
      if (db === undefined) return { ok: false, output: ASK_NO_DATABASE_OUTPUT }
      const request = askRequest(args)
      if (request.text === "") return { ok: false, output: ASK_EMPTY_TEXT_OUTPUT }
      const focusId = request.focusId
      if (focusId !== undefined && getFocus(db, focusId) === undefined) {
        return { ok: false, output: askMissingFocusOutput(focusId) }
      }
      const key = request.key
      const already = askDuplicate({
        onFocus: () => (focusId === undefined ? undefined : findOpenQuestionOnFocus(db, focusId)),
        byKey: () => (key === "" ? undefined : findOpenQuestionByKey(db, key)),
        byText: () => findOpenQuestion(db, request.text),
      })
      if (already !== undefined) return { ok: true, output: alreadyAsked(already) }
      let question: Question | undefined
      let opened: FocusItem | undefined
      try {
        const seq = opts.lastSeq?.()
        transaction(db, () => {
          const created = createQuestion(db, {
            text: request.text,
            options: request.options,
            ...(focusId === undefined ? {} : { focusId }),
            ...(key === "" ? {} : { key }),
            ...(seq === undefined ? {} : { seq }),
          })
          question = created
          if (focusId !== undefined) return
          const ticket = openQuestionTicket(db, created)
          if (ticket === undefined) throw new Error("a focus could not be opened for the question")
          const linked = setQuestionFocus(db, created.id, ticket.id)
          if (linked === undefined) throw new Error(`question ${created.id} vanished after linking`)
          opened = ticket
          question = linked
        })
      } catch (error) {
        return { ok: false, output: askFailedOutput(errorMessage(error)) }
      }
      if (question === undefined) return { ok: false, output: askFailedOutput("the question was not created") }
      const focus = opened ?? (focusId === undefined ? undefined : getFocus(db, focusId))
      const blocked = opened ?? (focus === undefined ? undefined : blockFocus(db, focus, question))
      opts.onQuestionsChange?.()
      try {
        opts.onQuestionAsked?.(question)
      } catch {}
      return { ok: true, output: askedOutput({ question, note: questionNote(question), opened, blocked, focus }) }
    },
  }
}

function blockFocus(db: MemoryDb, focus: FocusItem, question: Question): FocusItem | undefined {
  const refs = askBlockedRefs(focus, question)
  if (refs === undefined) return undefined
  try {
    return transitionFocus(db, { id: focus.id, state: "blocked", blockedBy: refs, source: "agent" })
  } catch {
    return undefined
  }
}
