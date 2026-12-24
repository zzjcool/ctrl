import { focusKeySlugFull } from "../focus/rules.ts"
import type { BlockedRef, FocusItem } from "../focus/types.ts"
import { limitExceededMessage } from "../limits.ts"
import {
  QUESTION_KEY_LIMIT,
  QUESTION_KEY_MAX,
  QUESTION_KEY_MAX_HARD,
  QUESTION_OPTIONS_LIMIT,
  QUESTION_OPTIONS_MAX,
  QUESTION_OPTIONS_MAX_HARD,
  QUESTION_OPTION_LIMIT,
  QUESTION_OPTION_MAX,
  QUESTION_OPTION_MAX_HARD,
  QUESTION_TEXT_LIMIT,
  QUESTION_TEXT_MAX,
  QUESTION_TEXT_MAX_HARD,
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
  "returns to open the moment the question is answered. A focus_message(mode:\"redirect\") sent to that item retires the question the " +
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

function askOptionsProblem(toolName: string, rawOptions: unknown): string | undefined {
  if (rawOptions === undefined || rawOptions === null) return undefined
  if (!Array.isArray(rawOptions)) {
    return `${toolName}: options 必须是字符串数组（提示上限 ${QUESTION_OPTIONS_MAX} 项，容错上限 ${QUESTION_OPTIONS_MAX_HARD} 项，每项 1–${QUESTION_OPTION_MAX} 字）；示例 ["方案 A","方案 B"]`
  }
  if (rawOptions.length > QUESTION_OPTIONS_MAX_HARD) {
    return limitExceededMessage({
      prefix: `${toolName}: `, label: "options 收到", current: rawOptions.length,
      spec: QUESTION_OPTIONS_LIMIT, kind: "count",
      fix: `请合并或删除到 ≤${QUESTION_OPTIONS_MAX} 个选项（容错上限 ${QUESTION_OPTIONS_MAX_HARD} 个；保留最关键的选择，其余写进 question）`,
    })
  }
  for (let index = 0; index < rawOptions.length; index += 1) {
    const raw = rawOptions[index]
    if (typeof raw !== "string") return `${toolName}: options[${index}]（第 ${index + 1} 项）必须是字符串；请改成 ≤${QUESTION_OPTION_MAX} 字的选项，如 "方案 A"`
    const trimmed = raw.trim()
    if (trimmed === "") return `${toolName}: options[${index}]（第 ${index + 1} 项）为空；请删除空选项或填写 1–${QUESTION_OPTION_MAX} 字的选项`
    const length = Array.from(trimmed).length
    if (length > QUESTION_OPTION_MAX_HARD) {
      return limitExceededMessage({
        prefix: `${toolName}: `, label: `options[${index}]（第 ${index + 1} 项）${JSON.stringify(trimmed)}`,
        current: length, spec: QUESTION_OPTION_LIMIT, kind: "char",
        fix: `请缩短该选项到 ≤${QUESTION_OPTION_MAX} 字（容错上限 ${QUESTION_OPTION_MAX_HARD} 字；建议 ≤20 字，说明放进 question）`,
      })
    }
  }
  return undefined
}

function askKeyProblem(toolName: string, rawKey: unknown): string | undefined {
  if (rawKey === undefined || rawKey === null) return undefined
  if (typeof rawKey !== "string") {
    return `${toolName}: key must be a string (hint max ${QUESTION_KEY_MAX}, hard max ${QUESTION_KEY_MAX_HARD} chars, e.g. rail-width-persist); 省略 key 可按问题文本去重`
  }
  const key = rawKey.trim()
  if (key === "") return undefined
  const slug = focusKeySlugFull(key)
  if (slug === "") return `${toolName}: key 需要包含至少一个字母或数字（示例 rail-width-persist）；省略 key 可避免按 key 去重`
  const length = Array.from(slug).length
  if (length <= QUESTION_KEY_MAX_HARD) return undefined
  return limitExceededMessage({
    prefix: `${toolName}: `, label: `key 归一化后为 ${JSON.stringify(slug)}`, current: length,
    spec: QUESTION_KEY_LIMIT, kind: "char",
    fix: `请缩短 key 到 ≤${QUESTION_KEY_MAX} 字（容错上限 ${QUESTION_KEY_MAX_HARD} 字；示例 rail-width-persist）`,
  })
}

export function askArgsValidationError(args: Record<string, unknown>, toolName: string = ASK_USER_TOOL_NAME): string | undefined {
  const rawQuestion = args.question
  if (rawQuestion !== undefined && rawQuestion !== null && typeof rawQuestion !== "string") {
    return `${toolName}: question must be a string (hint max ${QUESTION_TEXT_MAX}, hard max ${QUESTION_TEXT_MAX_HARD} characters); 请传非空问题文本`
  }
  const text = typeof rawQuestion === "string" ? rawQuestion.trim() : ""
  if (text === "") return toolName === ASK_USER_TOOL_NAME ? ASK_EMPTY_TEXT_OUTPUT : `${toolName}: question must be a non-empty string`
  const questionLength = Array.from(text).length
  if (questionLength > QUESTION_TEXT_MAX_HARD) {
    return limitExceededMessage({
      prefix: `${toolName}: `, label: "question", current: questionLength, spec: QUESTION_TEXT_LIMIT, kind: "char",
      fix: `请压缩到 ≤${QUESTION_TEXT_MAX} 字（容错上限 ${QUESTION_TEXT_MAX_HARD} 字），或拆成多个问题（把背景/细节放进 focus goal）`,
    })
  }
  const optionsProblem = askOptionsProblem(toolName, args.options)
  if (optionsProblem !== undefined) return optionsProblem
  const keyProblem = askKeyProblem(toolName, args.key)
  if (keyProblem !== undefined) return keyProblem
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
