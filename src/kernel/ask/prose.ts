import { ASK_USER_TOOL_NAME } from "./ask.ts"

export const PROSE_QUESTION_GATE_ENABLED = true

export const PROSE_QUESTION_MAX_LINES = 2

export const PROSE_QUESTION_SENTENCE_MAX_CHARS = 240

export const PROSE_QUESTION_LINE_MAX_CHARS = 160

const CODE_SPAN = /```[\s\S]*?```|`[^`\n]*`/gu

const URL_LIKE = /\b(?:https?:\/\/|www\.)[^\s）)】]+/giu

const SENTENCE_BREAK = /(?<=[。！？!?；;\n])/u

const QUESTION_TAIL = /[?？]["'”’」』`*_）)]*\s*$/u

const YES_NO_TAIL = /[吗呢][?？]\s*$/u

const ADDRESSES_USER = /(你|您|\byou\b)/iu

const DECISION_PHRASE =
  /(要不要|选哪|哪种方案|哪个方案|你来(?:定|选|决定|拍板|确认)|你(?:选|定|决定|拍板|确认)|等你(?:定|选|确认)|should i|shall i|do you want|would you like|which (?:one|option|approach)|your call|your decision|ok to|okay to|do you prefer)/iu

const CONFIRMATION_PHRASE = /(是否|是不是|需不需要|有没有必要|能不能|可不可以|可以吗|行不行|行吗|好不好|好吗|要我)/iu

const LEAD_MARKS = /^(?:[-*+•>#]+|\d+[.)]|["'“‘「『（(]+)\s*/u

const TRAILING_MARKS = /[\s"'”’」』*_`]+$/u

export interface ProseEventData {
  name?: string
  text?: string
  toolCalls?: readonly { name: string }[]
  [key: string]: unknown
}

export interface ProseEvent {
  seq: number
  type: string
  data: ProseEventData
}

export interface ProseQuestionOptions {
  enabled?: boolean
  limit?: number
}

interface ProseTurnWindow {
  texts: string[]
  asked: boolean
}

export function proseQuestions(text: string, limit: number = PROSE_QUESTION_MAX_LINES): string[] {
  const cap = Math.max(1, Math.trunc(limit))
  const found: string[] = []
  for (const sentence of sentencesOf(withoutCodeAndUrls(text))) {
    if (!looksLikeDecisionQuestion(sentence)) continue
    const line = proseLine(sentence)
    if (line === "" || found.includes(line)) continue
    found.push(line)
    if (found.length >= cap) break
  }
  return found
}

export function lastTurnProseQuestions(
  events: readonly ProseEvent[],
  before: number = Number.MAX_SAFE_INTEGER,
  opts: ProseQuestionOptions = {},
): string[] {
  if (!(opts.enabled ?? PROSE_QUESTION_GATE_ENABLED)) return []
  const window = lastTurnWindow(events, before)
  if (window.asked) return []
  const text = window.texts.at(-1) ?? ""
  if (text.trim() === "") return []
  return proseQuestions(text, opts.limit ?? PROSE_QUESTION_MAX_LINES)
}

function lastTurnWindow(events: readonly ProseEvent[], before: number): ProseTurnWindow {
  const start = lastUserIndex(events, before)
  if (start < 0) return { texts: [], asked: false }
  const texts: string[] = []
  let asked = false
  for (const event of events.slice(start + 1)) {
    if (event.seq > before) break
    if (event.type === "tool_call" && event.data.name === ASK_USER_TOOL_NAME) asked = true
    if (event.type !== "assistant_message") continue
    if ((event.data.toolCalls ?? []).some((call) => call.name === ASK_USER_TOOL_NAME)) asked = true
    const text = event.data.text
    if (typeof text === "string" && text.trim() !== "") texts.push(text)
  }
  return { texts, asked }
}

function lastUserIndex(events: readonly ProseEvent[], before: number): number {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event === undefined || event.seq > before) continue
    if (event.type === "user_message") return index
  }
  return -1
}

function withoutCodeAndUrls(text: string): string {
  return text.replace(CODE_SPAN, "\n").replace(URL_LIKE, " ")
}

function sentencesOf(text: string): string[] {
  return text
    .split(SENTENCE_BREAK)
    .map((sentence) => sentence.trim())
    .filter((sentence) => sentence !== "" && sentence.length <= PROSE_QUESTION_SENTENCE_MAX_CHARS)
}

function looksLikeDecisionQuestion(sentence: string): boolean {
  const decision = DECISION_PHRASE.test(sentence)
  if (!QUESTION_TAIL.test(sentence)) return decision
  if (decision) return true
  return ADDRESSES_USER.test(sentence) || YES_NO_TAIL.test(sentence) || CONFIRMATION_PHRASE.test(sentence)
}

function proseLine(sentence: string): string {
  const body = sentence
    .replace(LEAD_MARKS, "")
    .replace(TRAILING_MARKS, "")
    .replace(/\s+/gu, " ")
    .trim()
  if (body === "") return ""
  if (body.length <= PROSE_QUESTION_LINE_MAX_CHARS) return body
  return `${body.slice(0, PROSE_QUESTION_LINE_MAX_CHARS - 1)}…`
}
