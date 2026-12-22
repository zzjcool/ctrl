import { focusKeySlugFull } from "../focus/rules.ts"
import type { BlockedRef, FocusItem } from "../focus/types.ts"
import {
  QUESTION_KEY_MAX,
  QUESTION_OPTIONS_MAX,
  QUESTION_OPTION_MAX,
  QUESTION_TEXT_MAX,
  questionNote,
} from "./questions.ts"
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
  "Give a short stable `key` naming the thing being decided (e.g. rail-width-persist; normalized to letters/digits/hyphens, max 60 characters); asking again under " +
  "the same key returns the question that is already waiting instead of opening a second one. " +
  "Give `options` when the answer is a choice, so it can be answered with one tap. " +
  "Arguments are strict: `question` is required and at most 2000 Unicode characters, `options` at most 6 items each at most 400 characters, `key` at most 60 normalized characters; oversized or malformed arguments are rejected with a fix hint, never truncated. " +
  "Ask whenever the call belongs to the human: the direction, a spend, a change to what they see or use, a step that cannot be undone — a small step that looks reversible is still theirs to decide; the focus list is where they answer it."

export const ASK_NO_DATABASE_OUTPUT = "ask_user is unavailable: the memory database is not open"

export const ASK_EMPTY_TEXT_OUTPUT = "ask_user needs a question"

interface AskRequest {
  text: string
  options: string[]
  focusId: string | undefined
  key: string
}

interface AskLookups {
  onFocus: () => Question | undefined
  byKey: () => Question | undefined
  byText: () => Question | undefined
}

interface AskedOutputInput {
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

export function askArgsValidationError(args: Record<string, unknown>, toolName: string = ASK_USER_TOOL_NAME): string | undefined {
  const rawQuestion = args.question
  if (rawQuestion !== undefined && rawQuestion !== null && typeof rawQuestion !== "string") {
    return `${toolName}: question must be a string (required, max ${QUESTION_TEXT_MAX} characters); 请传非空问题文本`
  }
  const text = typeof rawQuestion === "string" ? rawQuestion.trim() : ""
  if (text === "") return toolName === ASK_USER_TOOL_NAME ? ASK_EMPTY_TEXT_OUTPUT : `${toolName}: question must be a non-empty string`
  const questionLength = Array.from(text).length
  if (questionLength > QUESTION_TEXT_MAX) {
    return (
      `${toolName}: question 当前 ${questionLength} 字，超过上限 ${QUESTION_TEXT_MAX} 字` +
      `（has ${questionLength} characters, max ${QUESTION_TEXT_MAX}）；` +
      `请压缩到 ≤${QUESTION_TEXT_MAX} 字，或拆成多个问题（把背景/细节放进 focus goal）`
    )
  }
  const rawOptions = args.options
  if (rawOptions !== undefined && rawOptions !== null) {
    if (!Array.isArray(rawOptions)) {
      return (
        `${toolName}: options 必须是字符串数组（最多 ${QUESTION_OPTIONS_MAX} 项，每项 1–${QUESTION_OPTION_MAX} 字）；` +
        `示例 ["方案 A","方案 B"]`
      )
    }
    if (rawOptions.length > QUESTION_OPTIONS_MAX) {
      return (
        `${toolName}: options 收到 ${rawOptions.length} 项，超过上限 ${QUESTION_OPTIONS_MAX} 项` +
        `（got ${rawOptions.length}, max ${QUESTION_OPTIONS_MAX}）；` +
        `请合并或删除到 ≤${QUESTION_OPTIONS_MAX} 个选项（保留最关键的选择，其余写进 question）`
      )
    }
    for (let index = 0; index < rawOptions.length; index += 1) {
      const raw = rawOptions[index]
      if (typeof raw !== "string") {
        return `${toolName}: options[${index}]（第 ${index + 1} 项）必须是字符串；请改成 ≤${QUESTION_OPTION_MAX} 字的选项，如 "方案 A"`
      }
      const trimmed = raw.trim()
      if (trimmed === "") {
        return `${toolName}: options[${index}]（第 ${index + 1} 项）为空；请删除空选项或填写 1–${QUESTION_OPTION_MAX} 字的选项`
      }
      const length = Array.from(trimmed).length
      if (length > QUESTION_OPTION_MAX) {
        return (
          `${toolName}: options[${index}]（第 ${index + 1} 项）${JSON.stringify(trimmed)} 当前 ${length} 字，` +
          `超过上限 ${QUESTION_OPTION_MAX} 字（has ${length} characters, max ${QUESTION_OPTION_MAX}）；` +
          `请缩短该选项到 ≤${QUESTION_OPTION_MAX} 字（建议 ≤20 字，说明放进 question）`
        )
      }
    }
  }
  const rawKey = args.key
  if (rawKey !== undefined && rawKey !== null) {
    if (typeof rawKey !== "string") {
      return `${toolName}: key must be a string (max ${QUESTION_KEY_MAX} chars, e.g. rail-width-persist); 省略 key 可按问题文本去重`
    }
    const key = rawKey.trim()
    if (key !== "") {
      const slug = focusKeySlugFull(key)
      if (slug === "") {
        return `${toolName}: key 需要包含至少一个字母或数字（示例 rail-width-persist）；省略 key 可避免按 key 去重`
      }
      const length = Array.from(slug).length
      if (length > QUESTION_KEY_MAX) {
        return (
          `${toolName}: key 归一化后为 ${JSON.stringify(slug)}，当前 ${length} 字，超过上限 ${QUESTION_KEY_MAX} 字` +
          `（has ${length} characters, max ${QUESTION_KEY_MAX}）；请缩短 key 到 ≤${QUESTION_KEY_MAX} 字（示例 rail-width-persist）`
        )
      }
    }
  }
  const rawFocus = args.focus_id
  if (rawFocus !== undefined && rawFocus !== null && typeof rawFocus !== "string") {
    return `${toolName}: focus_id must be a string (an existing focus id)`
  }
  return undefined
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
