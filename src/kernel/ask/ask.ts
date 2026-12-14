import type { BlockedRef, FocusItem } from "../focus/types.ts"
import { questionNote } from "./questions.ts"
import type { Question } from "./questions.ts"

export const ASK_USER_TOOL_NAME = "ask_user"

export const ASK_USER_TOOL_DESCRIPTION =
  "Put a decision you need from the human into their focus list, instead of asking in chat and hoping they see it. " +
  "Use it when the next step depends on their answer: which direction to take, whether to spend something, " +
  "whether a change may land. The question becomes an item the human answers from the panel; the answer comes " +
  "back to you as a user message starting with `回复问句 <id>：`. " +
  "Pass `focus_id` when a focus item must wait for the answer: that item becomes blocked on this question and " +
  "returns to open the moment the question is answered. A focus_amend sent to that item retires the question the " +
  "same way: the human's newer instruction supersedes it. If they close the question instead of answering it, the " +
  "work it held is dropped, never released. " +
  "`focus_id` is what holds that work until the answer; leave it out and a focus item is opened for the question " +
  "itself, so a question never sits outside the focus list. " +
  "Give a short stable `key` naming the thing being decided (e.g. rail-width-persist); asking again under " +
  "the same key returns the question that is already waiting instead of opening a second one. " +
  "Give `options` when the answer is a choice, so it can be answered with one tap. " +
  "Ask whenever the call belongs to the human: the direction, a spend, a change to what they see or use, a step that cannot be undone — a small step that looks reversible is still theirs to decide; the focus list is where they answer it."

export const ASK_NO_DATABASE_OUTPUT = "ask_user is unavailable: the memory database is not open"

export const ASK_EMPTY_TEXT_OUTPUT = "ask_user needs a question"

export interface AskRequest {
  text: string
  options: string[]
  focusId: string | undefined
  key: string
}

export interface AskLookups {
  onFocus: () => Question | undefined
  byKey: () => Question | undefined
  byText: () => Question | undefined
}

export interface AskedOutputInput {
  question: Question
  note: string
  opened: FocusItem | undefined
  blocked: FocusItem | undefined
  focus: FocusItem | undefined
}

export function askRequest(args: Record<string, unknown>): AskRequest {
  return {
    text: typeof args.question === "string" ? args.question.trim() : "",
    options: Array.isArray(args.options) ? args.options.map((option) => String(option ?? "")) : [],
    focusId: typeof args.focus_id === "string" && args.focus_id.trim() !== "" ? args.focus_id.trim() : undefined,
    key: typeof args.key === "string" ? args.key.trim() : "",
  }
}

export function askMissingFocusOutput(focusId: string): string {
  return `ask_user failed: focus ${focusId} does not exist`
}

export function askFailedOutput(reason: string): string {
  return `ask_user failed: ${reason}`
}

export function askDuplicate(lookups: AskLookups): Question | undefined {
  return lookups.onFocus() ?? lookups.byKey() ?? lookups.byText()
}

export function askBlockedRefs(focus: FocusItem, question: Question): BlockedRef[] | undefined {
  if (focus.state === "done" || focus.state === "dropped") return undefined
  const ref: BlockedRef = { kind: "user", id: question.id, note: questionNote(question) }
  const refs = (focus.blockedBy ?? []).filter((existing) => !(existing.kind === "user" && existing.id === question.id))
  refs.push(ref)
  return refs
}

export function alreadyAsked(question: Question): string {
  const where = question.focusId === undefined ? "" : `（focus ${question.focusId}）`
  const named = question.key === undefined ? "" : `，key ${question.key}`
  return `这件事已经在问了：${question.id}${where}${named}，等回答就行；别重复问。`
}

export function askedOutput(input: AskedOutputInput): string {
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
