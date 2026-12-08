import type { DatabaseSync } from "node:sqlite"
import type { ToolSpec } from "../engine/durable.ts"
import { getFocus, openQuestionTicket, transitionFocus } from "./focus.ts"
import type { BlockedRef, FocusItem } from "./focus.ts"
import {
  createQuestion,
  findOpenQuestion,
  findOpenQuestionByKey,
  findOpenQuestionOnFocus,
  questionNote,
  setQuestionFocus,
  QUESTION_OPTIONS_MAX,
  QUESTION_TEXT_MAX,
} from "./questions.ts"
import type { Question } from "./questions.ts"
import { errorMessage } from "../shared/strings.ts"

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
      "Put a decision you need from the human into their focus list, instead of asking in chat and hoping they see it. " +
      "Use it when the next step depends on their answer: which direction to take, whether to spend something, " +
      "whether a change may land. The question becomes an item the human answers from the panel; the answer comes " +
      "back to you as a user message starting with `回复问句 <id>：`. " +
      "Pass `focus_id` when a focus item must wait for the answer: that item becomes blocked on this question and " +
      "returns to open the moment the question is answered. If they close the question instead of answering it, the " +
      "work it held is dropped, never released. " +
      "`focus_id` is what holds that work until the answer; leave it out and a focus item is opened for the question " +
      "itself, so a question never sits outside the focus list. " +
      "Give a short stable `key` naming the thing being decided (e.g. rail-width-persist); asking again under " +
      "the same key returns the question that is already waiting instead of opening a second one. " +
      "Give `options` when the answer is a choice, so it can be answered with one tap. " +
      "Ask whenever the call belongs to the human: the direction, a spend, a change to what they see or use, a step that cannot be undone — a small step that looks reversible is still theirs to decide; the focus list is where they answer it.",
    parameters: {
      type: "object",
      properties: {
        question: {
          type: "string",
          description: `The decision, in one or two sentences (max ${QUESTION_TEXT_MAX} characters).`,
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
      if (db === undefined) return { ok: false, output: "ask_user is unavailable: the memory database is not open" }
      const text = typeof args.question === "string" ? args.question.trim() : ""
      if (text === "") return { ok: false, output: "ask_user needs a question" }
      const options = Array.isArray(args.options) ? args.options.map((option) => String(option ?? "")) : []
      const focusId = typeof args.focus_id === "string" && args.focus_id.trim() !== "" ? args.focus_id.trim() : undefined
      if (focusId !== undefined && getFocus(db, focusId) === undefined) {
        return { ok: false, output: `ask_user failed: focus ${focusId} does not exist` }
      }
      const key = typeof args.key === "string" ? args.key.trim() : ""
      const already =
        (focusId === undefined ? undefined : findOpenQuestionOnFocus(db, focusId)) ??
        (key === "" ? undefined : findOpenQuestionByKey(db, key)) ??
        findOpenQuestion(db, text)
      if (already !== undefined) return { ok: true, output: alreadyAsked(already) }
      let question: Question
      try {
        const seq = opts.lastSeq?.()
        question = createQuestion(db, {
          text,
          options,
          ...(focusId === undefined ? {} : { focusId }),
          ...(key === "" ? {} : { key }),
          ...(seq === undefined ? {} : { seq }),
        })
      } catch (error) {
        return { ok: false, output: `ask_user failed: ${errorMessage(error)}` }
      }
      const opened = focusId === undefined ? openQuestionTicket(db, question) : undefined
      if (opened !== undefined) question = setQuestionFocus(db, question.id, opened.id) ?? question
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

function alreadyAsked(question: Question): string {
  const where = question.focusId === undefined ? "" : `（focus ${question.focusId}）`
  const named = question.key === undefined ? "" : `，key ${question.key}`
  return `这件事已经在问了：${question.id}${where}${named}，等回答就行；别重复问。`
}

function askedOutput(input: {
  question: Question
  note: string
  opened: FocusItem | undefined
  blocked: FocusItem | undefined
  focus: FocusItem | undefined
}): string {
  const head = `已把问句 ${input.question.id} 放进 focus 列表：${input.note}`
  const heard = `人回答后你会收到「回复问句 ${input.question.id}：…」；人在面板上关掉这一问就不会回答你，那件事就算不做了。`
  if (input.opened !== undefined) {
    return `${head}\n已开 focus ${input.opened.id}，它变成 blocked，等这句回答；回答后它自己收成 done，被关掉则变成 dropped。在那之前它不会被派出去。\n${heard}`
  }
  if (input.blocked !== undefined) {
    return `${head}\n已挂到 focus ${input.blocked.id}，它变成 blocked，等这句回答；回答后它回到 open，被关掉则变成 dropped，不会被派出去。\n${heard}`
  }
  if (input.focus === undefined) return `${head}\n没有可挂的 focus，不拦住任何工作；${heard}`
  return `${head}\nfocus ${input.focus.id} 已经结束或不允许挂等待，所以没有拦它；${heard}`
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
