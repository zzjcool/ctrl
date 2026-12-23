import { FOCUS_API, QUESTIONS_API } from "./constants.js"
import { state } from "./store.js"
import { request, messageOf } from "./api.js"
import { chipToneOf } from "./chip.js"
import { closeDetail, detailPage, openDetail } from "./work.js"
import { readFocus } from "./focus-read.js"
import { toDate, absoluteTime } from "./time-format.js"
import { el, oneLine, isComposingEnter, setBusy } from "./web-utils.js"
import { renderProse } from "./prose.js"
import { paintMarkdownInline } from "./markdown.js"
import { refreshFocus } from "./focus.js"
import { focusAgentLinkEl } from "./focus-agent.js"
import { focusStageInfo } from "./focus-stage.js"
import { FOCUS_STATE_LABEL, focusStatusLabel } from "./focus-status.js"
import { focusDetailSkeleton, skeletonBox, skeletonLine } from "./skeleton.js"
import {
  createDetailViewStream,
  detailData,
  detailSections,
  detailTextFold,
  sectionNode,
} from "./focus-detail-info.js"
import { detailRenderKey, syncDetailSections } from "./focus-detail-diff.js"

const FOCUS_DETAIL_TARGETS = {
  open: ["doing", "review", "blocked", "dropped"],
  queued: ["open", "dropped"],
  waiting: ["doing", "review", "blocked", "dropped"],
  doing: ["review", "blocked", "open", "dropped"],
  blocked: ["doing", "done", "dropped"],
  review: ["done", "open", "blocked"],
  done: ["open"],
  dropped: ["open"],
}

const FOCUS_DETAIL_NEED = { open: "accept", queued: "accept", waiting: "accept", doing: "evidence", review: "", blocked: "why", done: "evidence", dropped: "reason" }

const FOCUS_DETAIL_ASK = {
  accept: "什么算做完（accept）",
  evidence: "一条证据（evidence）",
  why: "为什么卡住（why）",
  reason: "为什么放弃（reason）",
}

const FOCUS_DETAIL_REOPEN = "重开"
const FOCUS_DETAIL_EMPTY = "请先填写修改内容"
const FOCUS_DETAIL_INPUT_ID = "focus-detail-ask-input"

const FOCUS_DETAIL_QUESTION_HEADING = "等你回答"
const FOCUS_DETAIL_QUESTION_ANSWERED_HEADING = "已回答"
const FOCUS_DETAIL_QUESTION_CLOSED_HEADING = "问句"
const FOCUS_DETAIL_QUESTION_STATE = { answered: "已回答", withdrawn: "已撤回" }
const FOCUS_DETAIL_ANSWER_EMPTY = "请先填写回答"

const FOCUS_AMEND_INPUT_ID = "focus-detail-amend-input"

let detailId = ""
let detailPrev = null
let detailPending = null
let detailLoading = false
let detailView = {}
let detailStream = null
let detailRenderSig = null
const detailQuestionBusy = new Set()

function detailNodes() {
  const doc = typeof document === "undefined" ? null : document
  const get = (id) => (doc === null ? null : doc.getElementById(id))
  return {
    badge: get("focus-detail-badge"),
    title: get("focus-detail-title"),
    agent: get("focus-detail-agent"),
    text: get("focus-detail-text"),
    body: get("focus-detail-body"),
    note: get("focus-detail-note"),
  }
}

export function isFocusDetailOpen() {
  return detailPage() === "focus"
}

function disposeDetailStream() {
  if (detailStream !== null) {
    detailStream.dispose()
    detailStream = null
  }
}

export function closeFocusDetail() {
  if (!isFocusDetailOpen()) return false
  disposeDetailStream()
  detailPrev = null
  detailRenderSig = null
  return closeDetail()
}

function detailItem(id) {
  for (const pool of [state.focus, state.focusDoneItems]) {
    const found = (Array.isArray(pool) ? pool : []).find((entry) => entry !== null && typeof entry === "object" && entry.id === id)
    if (found) return found
  }
  const fetched = state.focusFetched instanceof Map ? state.focusFetched.get(id) : null
  return fetched !== null && typeof fetched === "object" ? fetched : null
}

export async function fetchFocusDetail(id) {
  const wanted = String(id === undefined || id === null ? "" : id).trim()
  if (wanted === "") return null
  try {
    const data = await request(`${FOCUS_API}/${encodeURIComponent(wanted)}`)
    const raw = data !== null && typeof data === "object" && data.item !== null && typeof data.item === "object" ? { items: [data.item] } : null
    const items = raw === null ? null : readFocus(raw)
    const item = Array.isArray(items) && items.length > 0 ? items[0] : null
    if (item === null) return null
    if (!(state.focusFetched instanceof Map)) state.focusFetched = new Map()
    state.focusFetched.set(wanted, item)
    return item
  } catch {
    return null
  }
}

function answeredItem(id) {
  const pool = Array.isArray(state.answered) ? state.answered : []
  return pool.find((entry) => entry !== null && typeof entry === "object" && entry.id === id) || null
}

function detailNote(text) {
  const note = detailNodes().note
  if (note === null) return
  note.hidden = text === ""
  note.textContent = text
}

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

function detailOptionButton(item, ref, option) {
  const button = el("button", "focus-detail-question-option", option)
  button.type = "button"
  button.dataset.questionId = ref.id
  button.addEventListener("click", () => void sendDetailAnswer(item.id, ref, option, button))
  return button
}

function detailReplyForm(item, ref, withOptions) {
  const form = el("form", "focus-detail-reply")
  const input = el("input", "focus-detail-reply-input")
  input.type = "text"
  input.autocomplete = "off"
  input.dataset.questionId = ref.id
  input.setAttribute("aria-label", "回答")
  input.placeholder = withOptions ? "或者自己写一句" : "写一句回答，Enter 回答"
  const send = el("button", "focus-detail-reply-send", "回答")
  send.type = "submit"
  send.dataset.questionId = ref.id
  form.addEventListener("submit", (event) => {
    event.preventDefault()
    const text = String(input.value || "").trim()
    if (text === "") {
      detailNote(FOCUS_DETAIL_ANSWER_EMPTY)
      return
    }
    void sendDetailAnswer(item.id, ref, text, send)
  })
  form.append(input, send)
  return form
}

function detailQuestionOpenBox(item, ref) {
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
    for (const option of options) bar.append(detailOptionButton(item, ref, option))
    box.append(bar)
  }
  box.append(detailReplyForm(item, ref, options.length > 0))
  return box
}

function detailQuestionClosedLine(ref) {
  const question = detailQuestionOf(ref)
  const stateWord = FOCUS_DETAIL_QUESTION_STATE[question.status] || "已回答"
  const answer = typeof question.answer === "string" ? oneLine(question.answer) : ""
  const said = answer === "" ? stateWord : `${stateWord}：${answer}`
  const line = el("div", "focus-detail-question-answered")
  line.dataset.questionId = ref.id
  line.dataset.status = String(question.status)
  line.title = answer === "" ? question.text : `${question.text}\n${said}`
  const text = el("div", "focus-detail-question-text focus-md")
  renderProse(text, question.text)
  line.append(text, el("p", "focus-detail-question-said", said))
  return line
}

function paintQuestions(item) {
  const all = detailQuestionList(item)
  if (all.length === 0) return null
  const terminal = item.state === "done" || item.state === "dropped" || item.state === "failed"
  const refs = terminal ? all.filter((ref) => detailQuestionOf(ref).status !== "open") : all
  if (refs.length === 0) return null
  const open = terminal ? [] : refs.filter((ref) => detailQuestionWaiting(ref))
  const box = el("div", "focus-detail-questions")
  for (const ref of open) box.append(detailQuestionOpenBox(item, ref))
  for (const ref of refs) {
    if (!terminal && detailQuestionWaiting(ref)) continue
    box.append(detailQuestionClosedLine(ref))
  }
  const anyAnswered = refs.some((ref) => detailQuestionOf(ref).status === "answered")
  const heading = open.length > 0 ? FOCUS_DETAIL_QUESTION_HEADING : anyAnswered ? FOCUS_DETAIL_QUESTION_ANSWERED_HEADING : FOCUS_DETAIL_QUESTION_CLOSED_HEADING
  return sectionNode(heading, box)
}

function markDetailAnswer(focusId, questionId, answer) {
  const item = detailItem(focusId)
  if (item === null) return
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

async function sendDetailAnswer(focusId, ref, text, button) {
  const questionId = ref.id
  if (detailQuestionBusy.has(questionId)) return
  detailQuestionBusy.add(questionId)
  setBusy(button, true)
  detailNote("")
  try {
    await request(`${QUESTIONS_API}/${encodeURIComponent(questionId)}/answer`, { method: "POST", body: { text } })
  } catch (error) {
    detailQuestionBusy.delete(questionId)
    if (detailId !== focusId) return
    setBusy(button, false)
    detailNote(`回答提交失败：${messageOf(error)}`)
    return
  }
  detailQuestionBusy.delete(questionId)
  if (detailId !== focusId) return
  markDetailAnswer(focusId, questionId, text)
  paintDetail()
  await refreshFocus()
  if (detailId !== focusId) return
  paintDetail()
}

function amendNode() {
  const box = el("form", "focus-detail-amend")
  const input = el("input", "focus-detail-amend-input")
  input.id = FOCUS_AMEND_INPUT_ID
  input.type = "text"
  input.placeholder = "追加一条要求…"
  input.setAttribute("aria-label", "补充需求")
  const append = el("button", "focus-detail-amend-send", "追加")
  append.type = "submit"
  const redirect = el("button", "focus-detail-amend-redirect", "改向")
  redirect.type = "button"
  redirect.addEventListener("click", () => void sendAmend(input, "redirect"))
  box.addEventListener("submit", (event) => {
    event.preventDefault()
    void sendAmend(input, "append")
  })
  box.append(input, append, redirect)
  return box
}

function amendSection(item) {
  if (item.state === "done" || item.state === "dropped") return null
  return sectionNode("补充需求", amendNode())
}

async function sendAmend(input, mode) {
  const id = detailId
  const text = input === null ? "" : String(input.value || "").trim()
  if (text === "") {
    detailNote(FOCUS_DETAIL_EMPTY)
    return
  }
  detailNote("")
  try {
    await request(`${FOCUS_API}/${encodeURIComponent(id)}/amend`, { method: "POST", body: { text, mode } })
  } catch (error) {
    if (detailId !== id) return
    detailNote(`保存失败：${messageOf(error)}`)
    return
  }
  if (detailId !== id) return
  input.value = ""
  await refreshFocus()
  if (detailId !== id) return
  paintDetail()
}

function needField(item, target) {
  const field = FOCUS_DETAIL_NEED[target] || ""
  if (field === "") return ""
  if (field === "evidence") return (Array.isArray(item.evidence) ? item.evidence : []).length > 0 ? "" : field
  return typeof item[field] === "string" && item[field] !== "" ? "" : field
}

function moveLabel(item, target) {
  if (target === "open" && (item.state === "done" || item.state === "dropped")) return FOCUS_DETAIL_REOPEN
  return FOCUS_STATE_LABEL[target] || target
}

function moveButton(item, target) {
  const button = el("button", "focus-detail-move", moveLabel(item, target))
  button.type = "button"
  button.dataset.state = target
  button.addEventListener("click", () => startMove(target))
  return button
}

function askNode(field, target) {
  const box = el("div", "focus-detail-ask")
  const label = el("label", "focus-detail-ask-label", FOCUS_DETAIL_ASK[field] || field)
  label.htmlFor = FOCUS_DETAIL_INPUT_ID
  const input = el("input", "focus-detail-ask-input")
  input.id = FOCUS_DETAIL_INPUT_ID
  input.type = "text"
  input.dataset.state = target
  const send = el("button", "focus-detail-ask-send", "确认")
  send.type = "button"
  send.addEventListener("click", () => void confirmMove(input, target, field))
  input.addEventListener("keydown", (event) => {
    if (event === null || event.key !== "Enter" || isComposingEnter(event)) return
    event.preventDefault()
    void confirmMove(input, target, field)
  })
  box.append(label, input, send)
  return box
}

function paintMoves(item, rolling) {
  const box = el("div", rolling === true ? "focus-detail-moves is-roll" : "focus-detail-moves")
  const targets = FOCUS_DETAIL_TARGETS[item.state] || []
  for (const target of targets) box.append(moveButton(item, target))
  if (detailPending === null) return box
  box.append(askNode(detailPending.field, detailPending.target))
  return sectionNode("操作", box)
}

function answeredStamp(value) {
  return toDate(value) === null ? "" : absoluteTime(value)
}

function answeredMeta(question) {
  const status = typeof question.status === "string" && question.status !== "" ? question.status : "answered"
  const rows = [
    ["状态", FOCUS_DETAIL_QUESTION_STATE[status] || "已回答"],
    ["提问", answeredStamp(question.askedAt)],
    [status === "withdrawn" ? "关闭" : "回答", answeredStamp(question.closedAt)],
    ["原 focus", typeof question.focusId === "string" ? question.focusId : ""],
    ["关闭原因", typeof question.closedReason === "string" ? question.closedReason : ""],
  ]
  return rows.filter(([, value]) => typeof value === "string" && value !== "")
}

function paintAnsweredMeta(question) {
  const box = el("dl", "focus-detail-meta")
  for (const [key, value] of answeredMeta(question)) box.append(el("dt", "focus-detail-key", key), el("dd", "focus-detail-value", value))
  return box.childElementCount === 0 ? null : sectionNode("信息", box)
}

function paintAnsweredOptions(question) {
  const options = Array.isArray(question.options) ? question.options : []
  if (options.length === 0) return null
  const list = el("ul", "focus-detail-options")
  for (const option of options) {
    const row = el("li", "focus-detail-option", option)
    if (option === question.answer) {
      row.classList.add("is-picked")
      row.dataset.picked = "true"
      row.setAttribute("aria-current", "true")
      row.append(el("span", "focus-detail-option-flag", "已选"))
    }
    list.append(row)
  }
  return sectionNode("选项", list)
}

function paintAnsweredReply(question) {
  const answer = typeof question.answer === "string" ? question.answer.trim() : ""
  const box = el("div", answer === "" ? "focus-detail-answer" : "focus-detail-answer focus-md")
  if (answer === "") box.textContent = "（没有回答内容）"
  else renderProse(box, answer)
  return sectionNode("回答", box)
}

function paintDetailSkeleton(nodes) {
  if (nodes.badge !== null) {
    nodes.badge.textContent = ""
    nodes.badge.dataset.state = "loading"
    nodes.badge.dataset.chip = ""
    nodes.badge.classList.add("is-skeleton")
  }
  if (nodes.title !== null) {
    nodes.title.hidden = true
    nodes.title.replaceChildren()
  }
  if (nodes.agent !== null) {
    const link = el("span", "ws-agent-link")
    link.appendChild(skeletonLine())
    nodes.agent.replaceChildren(link)
  }
  if (nodes.text !== null) {
    nodes.text.hidden = false
    const lead = el("div", "ws-detail-lead")
    const title = el("div", "ws-detail-title")
    title.append(el("span", "skeleton-line ws-title-tall"), el("span", "skeleton-line ws-title-tall ws-64"))
    lead.append(title, skeletonBox(3))
    nodes.text.replaceChildren(lead)
  }
  if (nodes.body !== null) nodes.body.replaceChildren(...focusDetailSkeleton())
  detailNote("")
}

function paintAnsweredDetail(question, nodes) {
  const status = typeof question.status === "string" && question.status !== "" ? question.status : "answered"
  if (nodes.badge !== null) {
    nodes.badge.classList.remove("is-skeleton")
    nodes.badge.textContent = FOCUS_DETAIL_QUESTION_STATE[status] || "已回答"
    nodes.badge.dataset.state = status
    nodes.badge.dataset.chip = status === "withdrawn" ? "muted" : "ok"
  }
  if (nodes.title !== null) {
    nodes.title.hidden = true
    nodes.title.replaceChildren()
  }
  if (nodes.agent !== null) nodes.agent.replaceChildren()
  if (nodes.text !== null) {
    nodes.text.hidden = false
    renderProse(nodes.text, question.text)
  }
  if (nodes.body !== null) {
    const sections = [paintAnsweredMeta(question), paintAnsweredOptions(question), paintAnsweredReply(question)]
    nodes.body.replaceChildren(...sections.filter((node) => node !== null))
  }
  detailNote("")
}

function detailTitle(data) {
  const title = typeof data.title === "string" ? data.title.trim() : ""
  if (title !== "") return title
  const text = typeof data.text === "string" ? data.text : ""
  return text.split("\n").map((line) => line.trim()).find((line) => line !== "") || ""
}

function paintDetailHeader(data, nodes, fold, rolling) {
  if (nodes.badge !== null) {
    nodes.badge.classList.remove("is-skeleton")
    nodes.badge.classList.remove("is-roll")
    if (rolling === true) {
      if (typeof nodes.badge.getBoundingClientRect === "function") nodes.badge.getBoundingClientRect()
      nodes.badge.classList.add("is-roll")
    }
    nodes.badge.textContent = focusStatusLabel(data)
    nodes.badge.dataset.state = data.state
    nodes.badge.dataset.chip = chipToneOf(data.state)
  }
  const title = detailTitle(data)
  if (nodes.title !== null) {
    nodes.title.hidden = title === ""
    if (title === "") nodes.title.replaceChildren()
    else paintMarkdownInline(nodes.title, title)
  }
  if (nodes.agent !== null) {
    const roleName = typeof data.roleName === "string" ? data.roleName.trim() : ""
    const roleId = typeof data.roleId === "string" ? data.roleId.trim() : ""
    const roleLabel = roleName !== "" ? roleName : roleId
    const parts = []
    if (roleLabel !== "") {
      const role = el("span", "focus-detail-role", roleLabel)
      role.title = roleName !== "" && roleId !== "" ? `角色：${roleName}（${roleId}）` : `角色：${roleLabel}`
      if (roleId !== "") role.dataset.roleId = roleId
      parts.push(role)
    }
    parts.push(focusAgentLinkEl(data))
    nodes.agent.replaceChildren(...parts)
  }
  if (nodes.text !== null) {
    nodes.text.hidden = fold !== null
    if (fold === null) renderProse(nodes.text, data.text)
    else nodes.text.replaceChildren()
  }
}

function detailTransition(data) {
  const info = focusStageInfo(data)
  const snapshot = {
    state: typeof data.state === "string" ? data.state : "",
    stage: info === null ? "" : info.key,
    percent: info === null ? "" : `${info.percent}%`,
  }
  const old = detailPrev
  const stateChanged = old !== null && old.state !== "" && old.state !== snapshot.state
  const stageChanged = old !== null && old.stage !== "" && old.stage !== snapshot.stage
  const prevStage = old === null ? undefined : { stage: old.stage, percent: old.percent }
  detailPrev = snapshot
  return { stateChanged, stageChanged, prevStage, rolling: stateChanged || stageChanged }
}

function paintDetail() {
  detailRenderSig = null
  const item = detailItem(detailId)
  const nodes = detailNodes()
  if (item === null) {
    const question = answeredItem(detailId)
    if (question === null) {
      if (detailLoading) paintDetailSkeleton(nodes)
      else closeFocusDetail()
      return
    }
    paintAnsweredDetail(question, nodes)
    return
  }
  detailLoading = false
  const data = detailData(item, detailView)
  const fold = detailTextFold(data)
  const fx = detailTransition(data)
  paintDetailHeader(data, nodes, fold, fx.stateChanged)
  if (nodes.body !== null) {
    const info = el("div", "focus-detail-sections")
    info.replaceChildren(...detailSections(data, state.focus, fold, { prev: fx.prevStage, rolling: fx.rolling }))
    const controls = [paintQuestions(item), amendSection(item), paintMoves(item, fx.stateChanged)].filter((node) => node !== null)
    nodes.body.replaceChildren(info, ...controls)
  }
  detailNote("")
  detailRenderSig = detailRenderKey(data, state.focus)
}

function repaintDetailInfo() {
  const item = detailItem(detailId)
  if (item === null) return
  const nodes = detailNodes()
  const data = detailData(item, detailView)
  const fold = detailTextFold(data)
  const sig = detailRenderKey(data, state.focus)
  if (sig === detailRenderSig) return
  const fx = detailTransition(data)
  paintDetailHeader(data, nodes, fold, fx.stateChanged)
  const box = nodes.body === null ? null : nodes.body.querySelector(".focus-detail-sections")
  if (box !== null) syncDetailSections(box, data, state.focus, fold, { prev: fx.prevStage, rolling: fx.rolling })
  detailRenderSig = sig
}

function detailHasActor(item) {
  if (item === null || typeof item !== "object") return false
  if (typeof item.actorState === "string" && item.actorState !== "") return true
  if (typeof item.actorStatus === "string" && item.actorStatus !== "") return true
  return item.source === "focus_actor"
}

function startDetailStream(id) {
  disposeDetailStream()
  detailView = {}
  detailStream = createDetailViewStream(id, (view) => {
    if (detailId !== id) return
    detailView = view && typeof view === "object" ? view : {}
    repaintDetailInfo()
  })
}

function startMove(target) {
  const item = detailItem(detailId)
  if (item === null) return
  const field = needField(item, target)
  if (field === "") {
    void sendMove(target, "", "")
    return
  }
  detailPending = { target, field }
  paintDetail()
  const input = typeof document === "undefined" ? null : document.getElementById(FOCUS_DETAIL_INPUT_ID)
  if (input !== null && typeof input.focus === "function") input.focus()
}

async function confirmMove(input, target, field) {
  const text = input === null ? "" : String(input.value || "").trim()
  if (text === "") {
    detailNote(FOCUS_DETAIL_EMPTY)
    return
  }
  await sendMove(target, field, text)
}

function moveBody(id, target, field, text) {
  const body = { id, state: target }
  if (field === "evidence") body.evidence = [text]
  else if (field !== "") body[field] = text
  return body
}

async function sendMove(target, field, text) {
  const id = detailId
  const item = detailItem(id)
  if (item === null) return
  detailNote("")
  try {
    await request(FOCUS_API, { method: "POST", body: moveBody(id, target, field, text) })
  } catch (error) {
    if (detailId !== id) return
    detailNote(`保存失败：${messageOf(error)}`)
    return
  }
  if (detailId !== id) return
  detailPending = null
  item.state = target
  item.updatedAt = new Date().toISOString()
  paintDetail()
  void refreshFocus()
}

function openAnsweredDetail(id) {
  detailId = id
  detailPrev = null
  detailPending = null
  detailLoading = false
  detailView = {}
  detailRenderSig = null
  disposeDetailStream()
  paintDetail()
  return openDetail("focus", id, () => {
    disposeDetailStream()
    detailId = ""
    detailPrev = null
    detailPending = null
    detailLoading = false
    detailView = {}
    detailRenderSig = null
  })
}

export function openFocusDetailPending(id) {
  const wanted = String(id === undefined || id === null ? "" : id).trim()
  if (wanted === "") return false
  detailId = wanted
  detailPrev = null
  detailPending = null
  detailLoading = true
  detailView = {}
  detailRenderSig = null
  paintDetail()
  return openDetail("focus", wanted, () => {
    disposeDetailStream()
    detailId = ""
    detailPrev = null
    detailPending = null
    detailLoading = false
    detailView = {}
    detailRenderSig = null
  })
}

export function openFocusDetail(id) {
  const wanted = String(id === undefined || id === null ? "" : id).trim()
  if (wanted === "") return false
  const item = detailItem(wanted)
  if (item === null && answeredItem(wanted) !== null) return openAnsweredDetail(wanted)
  if (item === null) return false
  detailId = wanted
  detailPrev = null
  detailPending = null
  detailLoading = false
  detailView = {}
  detailRenderSig = null
  paintDetail()
  const opened = openDetail("focus", wanted, () => {
    disposeDetailStream()
    detailId = ""
    detailPrev = null
    detailPending = null
    detailLoading = false
    detailView = {}
    detailRenderSig = null
  })
  if (opened && detailHasActor(item)) startDetailStream(wanted)
  return opened
}
