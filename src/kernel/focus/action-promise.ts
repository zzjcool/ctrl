export const MAIN_ACTION_TOOLS = [
  "focus_open",
  "focus_message",
  "focus_update",
  "focus_drop",
  "ask_user",
  "answer_question",
  "proposal_action",
] as const

export const MAX_ACTION_PROMISE_CONTINUATIONS = 1

export const ACTION_PROMISE_CONTINUATION_PROMPT =
  "[ctrl] 护栏提醒：你在上一条回复里预告了即将发起 Focus 操作，但本轮尚未调用任何路由写工具（focus_open / focus_message / focus_update / focus_drop / ask_user）。" +
  "如果前置条件已满足，请立即调用对应工具执行（多阶段后续任务可在 focus_open 上传入 depends_on 声明前置依赖）；" +
  "如果仍需用户拍板或尚有前置条件未完成，请用 ask_user 提问或明确写清正在等待什么，切勿只在正文口头预告后停下。"

const CODE_SPAN = /```[\s\S]*?```|`[^`\n]*`/gu

const URL_LIKE = /\b(?:https?:\/\/|www\.)[^\s）)】]+/giu

const SENTENCE_BREAK = /(?<=[。！？!?；;\n])/u

const QUESTION_TAIL = /[?？]["'”’」』*_`）)]*\s*$/u

const WAIT_OR_CONDITIONAL_CN =
  /等.{0,24}(?:后|完|完成|交付|合入|结束|确认|回复|收尾)|如果|若你|需要我|是否要|要不要|等你|待.{0,16}(?:后|完|完成|交付)|之后再|稍后再|下一轮再/u

const WAIT_OR_CONDITIONAL_EN =
  /\b(?:once|after|when|until|if you|would you like|should i|shall i|want me to)\b/iu

const PAST_OR_NEGATED_CN =
  /(?:已|已经|刚才已|刚已|此前已|无需|不用|不必|不再|暂不|不要|别)(?:经)?(?:开|新开|新建|创建|启动|拉起|派发|发起|reopen|唤醒|发送)/u

const PAST_OR_NEGATED_EN =
  /\b(?:already|have|has|just)\s+(?:opened|created|started|launched|dispatched|reopened|messaged)\b|\b(?:do not|don't|won't|no need to)\s+(?:open|create|start|dispatch|reopen)\b/iu

const FOCUS_REFERENCE = /focus/iu

const PROMISE_CN =
  /(?:(?:接下来|下面|现在|随后|马上|这就|立刻|我来|我先|我就|我再|我会|我将)|^[>*\-\s]*我(?:先|来|去|直接|马上|立刻)?)[^。！？!?；;\n]{0,12}?(?:新开|新建|创建|启动|拉起|派发|发起|reopen|唤醒|开(?:一个|一条|出|启|设)?)/iu

const PROMISE_EN =
  /(?:^|[,;\s])(?:next\s*,?\s*)?(?:i(?:'ll| will| am going to)|let me)\s+(?:immediately\s+|now\s+)?(?:open|create|start|launch|dispatch|reopen|message)\s+(?:a\s+|an\s+|the\s+|new\s+)?[^\n.!?]{0,40}\bfocus\b/iu

const SNIPPET_MAX = 160

export function isMainActionTool(name: string): boolean {
  return (MAIN_ACTION_TOOLS as readonly string[]).includes(name)
}

export function detectUnfulfilledFocusPromise(text: string): string | undefined {
  for (const sentence of sentencesOf(withoutCodeAndUrls(text))) {
    if (!isPromiseSentence(sentence)) continue
    return snippetOf(sentence)
  }
  return undefined
}

function withoutCodeAndUrls(text: string): string {
  return text.replace(CODE_SPAN, "\n").replace(URL_LIKE, " ")
}

function sentencesOf(text: string): string[] {
  return text
    .split(SENTENCE_BREAK)
    .map((sentence) => sentence.trim())
    .filter((sentence) => sentence !== "")
}

function isPromiseSentence(sentence: string): boolean {
  if (QUESTION_TAIL.test(sentence)) return false
  if (WAIT_OR_CONDITIONAL_CN.test(sentence) || WAIT_OR_CONDITIONAL_EN.test(sentence)) return false
  if (PAST_OR_NEGATED_CN.test(sentence) || PAST_OR_NEGATED_EN.test(sentence)) return false
  if (!FOCUS_REFERENCE.test(sentence)) return false
  return PROMISE_CN.test(sentence) || PROMISE_EN.test(sentence)
}

function snippetOf(sentence: string): string {
  const clean = sentence.replace(/\s+/gu, " ").trim()
  if (clean.length <= SNIPPET_MAX) return clean
  return `${clean.slice(0, SNIPPET_MAX - 1)}…`
}
