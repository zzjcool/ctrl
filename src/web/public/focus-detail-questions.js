import { t, onLocaleChange } from "./i18n.js"
import { QUESTIONS_API } from "./constants.js"
import { request, messageOf } from "./api.js"
import { el, oneLine, setBusy } from "./web-utils.js"
import { renderProse } from "./prose.js"
import { sectionNode } from "./focus-detail-info.js"

let FOCUS_DETAIL_QUESTION_HEADING = t("focus.waiting-for-your-answer")
onLocaleChange(() => { FOCUS_DETAIL_QUESTION_HEADING = t("focus.waiting-for-your-answer") })
let FOCUS_DETAIL_QUESTION_ANSWERED_HEADING = t("focus.answered")
onLocaleChange(() => { FOCUS_DETAIL_QUESTION_ANSWERED_HEADING = t("focus.answered") })
let FOCUS_DETAIL_QUESTION_CLOSED_HEADING = t("focus.questions")
onLocaleChange(() => { FOCUS_DETAIL_QUESTION_CLOSED_HEADING = t("focus.questions") })
let FOCUS_DETAIL_QUESTION_STATE = { answered: t("focus.answered"), withdrawn: t("focus.withdrawn") }
onLocaleChange(() => { FOCUS_DETAIL_QUESTION_STATE = { answered: t("focus.answered"), withdrawn: t("focus.withdrawn") } })
let FOCUS_DETAIL_ANSWER_EMPTY = t("focus.enter-an-answer-first")
onLocaleChange(() => { FOCUS_DETAIL_ANSWER_EMPTY = t("focus.enter-an-answer-first") })
const QUESTION_BUSY = new Set()

function detailQuestionOf(ref) {
  const question = ref === null || typeof ref !== "object" ? null : ref.question
  if (question === null || typeof question !== "object") return null
  const text = typeof question.text === "string" ? question.text.trim() : ""
  return text === "" ? null : question
}

function detailQuestionRefs(item) {
  const refs = Array.isArray(item.blockedBy) ? item.blockedBy : []
  return refs.filter(
    (ref) => ref !== null && typeof ref === "object" && ref.kind === "user" && typeof ref.id === "string" && ref.id !== "" && detailQuestionOf(ref) !== null,
  )
}

function detailQuestionList(item) {
  const byId = new Map()
  const order = []
  const add = (id, ref) => {
    const key = typeof id === "string" ? id.trim() : ""
    if (key === "") return
    const question = detailQuestionOf(ref)
    if (question === null) return
    const existing = byId.get(key)
    if (existing === undefined) {
      byId.set(key, { kind: "user", id: key, met: ref.met === true, question: { ...question } })
      order.push(key)
      return
    }
    const merged = { ...existing.question, ...question }
    if (typeof question.answer !== "string" && question.status !== "answered") delete merged.answer
    existing.question = merged
    existing.met = ref.met === true
  }
  for (const entry of Array.isArray(item.questions) ? item.questions : []) {
    if (!entry || typeof entry !== "object") continue
    const id = entry.id === undefined || entry.id === null ? "" : String(entry.id).trim()
    add(id, { kind: "user", id, met: entry.status !== "open", question: entry })
  }
  for (const ref of detailQuestionRefs(item)) add(ref.id, ref)
  return order.map((id) => byId.get(id))
}

function detailQuestionWaiting(ref) {
  return ref.met !== true && detailQuestionOf(ref).status === "open"
}

function detailQuestionOptions(question) {
  const options = Array.isArray(question.options) ? question.options : []
  return options.filter((option) => typeof option === "string" && option.trim() !== "")
}

function detailOptionButton(item, ref, option, ctx) {
  const button = el("button", "c-btn is-secondary focus-detail-question-option", option)
  button.type = "button"
  button.dataset.questionId = ref.id
  button.addEventListener("click", () => void sendDetailAnswer(item.id, ref, option, button, ctx))
  return button
}

function detailReplyForm(item, ref, withOptions, ctx) {
  const form = el("form", "focus-detail-reply")
  const input = el("input", "focus-detail-reply-input")
  input.type = "text"
  input.autocomplete = "off"
  input.dataset.questionId = ref.id
  input.setAttribute("aria-label", t("focus.answer"))
  input.placeholder = withOptions ? t("focus.or-write-your-own-answer") : t("focus.type-an-answer-press-enter-to-submit")
  const send = el("button", "c-btn is-secondary focus-detail-reply-send", t("focus.answer"))
  send.type = "submit"
  send.dataset.questionId = ref.id
  form.addEventListener("submit", (event) => {
    event.preventDefault()
    const text = String(input.value || "").trim()
    if (text === "") {
      ctx.note(FOCUS_DETAIL_ANSWER_EMPTY)
      return
    }
    void sendDetailAnswer(item.id, ref, text, send, ctx)
  })
  form.append(input, send)
  return form
}

function detailQuestionOpenBox(item, ref, ctx) {
  const question = detailQuestionOf(ref)
  const box = el("div", "focus-detail-question")
  box.dataset.questionId = ref.id
  box.dataset.status = "open"
  const text = el("div", "focus-detail-question-text focus-md")
  renderProse(text, question.text)
  box.append(text)
  const options = detailQuestionOptions(question)
  if (options.length > 0) {
    const bar = el("div", "focus-detail-question-options")
    for (const option of options) bar.append(detailOptionButton(item, ref, option, ctx))
    box.append(bar)
  }
  box.append(detailReplyForm(item, ref, options.length > 0, ctx))
  return box
}

function detailQuestionClosedLine(ref) {
  const question = detailQuestionOf(ref)
  const stateWord = FOCUS_DETAIL_QUESTION_STATE[question.status] || t("focus.answered")
  const answer = typeof question.answer === "string" ? oneLine(question.answer) : ""
  const said = answer === "" ? stateWord : t("format.colon", [stateWord, answer])
  const line = el("div", "focus-detail-question-answered")
  line.dataset.questionId = ref.id
  line.dataset.status = String(question.status)
  line.title = answer === "" ? question.text : `${question.text}\n${said}`
  const text = el("div", "focus-detail-question-text focus-md")
  renderProse(text, question.text)
  line.append(text, el("p", "focus-detail-question-said", said))
  return line
}

export function paintQuestions(item, ctx) {
  const all = detailQuestionList(item)
  if (all.length === 0) return null
  const terminal = item.state === "done" || item.state === "dropped" || item.state === "failed" || item.state === "stopped" || item.actorState === "stopped"
  const refs = terminal ? all.filter((ref) => detailQuestionOf(ref).status !== "open") : all
  if (refs.length === 0) return null
  const open = terminal ? [] : refs.filter((ref) => detailQuestionWaiting(ref))
  const box = el("div", "focus-detail-questions")
  for (const ref of open) box.append(detailQuestionOpenBox(item, ref, ctx))
  for (const ref of refs) {
    if (!terminal && detailQuestionWaiting(ref)) continue
    box.append(detailQuestionClosedLine(ref))
  }
  const anyAnswered = refs.some((ref) => detailQuestionOf(ref).status === "answered")
  const heading = open.length > 0 ? FOCUS_DETAIL_QUESTION_HEADING : anyAnswered ? FOCUS_DETAIL_QUESTION_ANSWERED_HEADING : FOCUS_DETAIL_QUESTION_CLOSED_HEADING
  return sectionNode(heading, box)
}

function markDetailAnswer(item, questionId, answer) {
  if (item === null || item === undefined) return
  for (const question of Array.isArray(item.questions) ? item.questions : []) {
    if (!question || typeof question !== "object") continue
    const id = question.id === undefined || question.id === null ? "" : String(question.id).trim()
    if (id !== questionId) continue
    question.status = "answered"
    question.answer = answer
  }
  for (const ref of detailQuestionRefs(item)) {
    if (ref.id !== questionId) continue
    const question = detailQuestionOf(ref)
    ref.met = true
    question.status = "answered"
    question.answer = answer
  }
}

async function sendDetailAnswer(focusId, ref, text, button, ctx) {
  const questionId = ref.id
  if (QUESTION_BUSY.has(questionId)) return
  QUESTION_BUSY.add(questionId)
  setBusy(button, true)
  ctx.note("")
  try {
    await request(`${QUESTIONS_API}/${encodeURIComponent(questionId)}/answer`, { method: "POST", body: { text } })
  } catch (error) {
    QUESTION_BUSY.delete(questionId)
    if (!ctx.isActive(focusId)) return
    setBusy(button, false)
    ctx.note(t("focus.failed-to-submit-answer-0", [messageOf(error)]))
    return
  }
  QUESTION_BUSY.delete(questionId)
  if (!ctx.isActive(focusId)) return
  const item = ctx.itemOf(focusId)
  markDetailAnswer(item, questionId, text)
  ctx.repaint()
  await ctx.refreshFocus()
  if (!ctx.isActive(focusId)) return
  const fresh = ctx.itemOf(focusId)
  if (fresh !== item) markDetailAnswer(fresh, questionId, text)
  ctx.repaint()
}

export function hasOpenQuestion(item) {
  if (item === null || typeof item !== "object" || item.state === "stopped" || item.actorState === "stopped") return false
  return detailQuestionList(item).some((ref) => detailQuestionWaiting(ref))
}

export function drawerQuestions(item) {
  const merged = new Map()
  for (const entry of Array.isArray(item.questions) ? item.questions : []) {
    if (entry && typeof entry === "object" && entry.id !== undefined && entry.id !== null) merged.set(String(entry.id), entry)
  }
  for (const ref of detailQuestionList(item)) merged.set(ref.id, { ...ref.question, id: ref.id, status: ref.met === true ? "answered" : ref.question.status })
  return [...merged.values()]
}
