import { FOCUS_API, QUESTIONS_API } from "./constants.js"
import { state } from "./store.js"
import { request, messageOf } from "./api.js"
import { chipToneOf } from "./chip.js"
import { closeDetail, detailPage, openDetail } from "./work.js"
import { timeLabel, toDate, absoluteTime } from "./time-format.js"
import { el, oneLine, isComposingEnter, setBusy } from "./web-utils.js"
import { ackFocusItem, openTimelineAt } from "./focus-unread.js"
import { renderProse } from "./prose.js"
import { paintMarkdownInline } from "./markdown.js"
import { refreshFocus } from "./focus.js"
import { disposeFocusDirect, focusDirectSection } from "./focus-direct.js"
import { focusAgentLinkEl } from "./focus-agent.js"
import { focusDetailSkeleton, skeletonBox } from "./skeleton.js"

const FOCUS_DETAIL_TARGETS = {
  open: ["doing", "review", "blocked", "dropped"],
  doing: ["review", "blocked", "open", "dropped"],
  blocked: ["doing", "done", "dropped"],
  review: ["done", "open", "blocked"],
  done: ["open"],
  dropped: ["open"],
}

const FOCUS_DETAIL_LABEL = { open: "待做", doing: "在做", blocked: "卡住", review: "待复核", done: "完成", dropped: "放弃" }

const FOCUS_DETAIL_NEED = { open: "accept", doing: "evidence", review: "", blocked: "why", done: "evidence", dropped: "reason" }

const FOCUS_DETAIL_ASK = {
  accept: "什么算做完（accept）",
  evidence: "一条证据（evidence）",
  why: "为什么卡住（why）",
  reason: "为什么放弃（reason）",
}

const FOCUS_DETAIL_ATOM = ["job", "proposal"]

const FOCUS_DETAIL_REOPEN = "重开"
const FOCUS_DETAIL_EMPTY = "先写一句再改"
const FOCUS_DETAIL_TITLE_CHARS = 48
const FOCUS_DETAIL_STAGE_CHARS = 40
const FOCUS_DETAIL_FOLD_CHARS = 240
const FOCUS_DETAIL_INPUT_ID = "focus-detail-ask-input"

const FOCUS_DETAIL_QUESTION_HEADING = "等你回答"
const FOCUS_DETAIL_QUESTION_CLOSED_HEADING = "问句"
const FOCUS_DETAIL_QUESTION_STATE = { answered: "已回答", withdrawn: "已撤回" }
const FOCUS_DETAIL_ANSWER_EMPTY = "先写一句再回答"
const FOCUS_DETAIL_QUESTION_CHARS = 60

const FOCUS_AMEND_INPUT_ID = "focus-detail-amend-input"

const FOCUS_DETAIL_REVISION_LABEL = { pending: "待生效", steered: "已注入", consumed: "已消化", superseded: "已作废" }

const FOCUS_DETAIL_REVISION_KIND = { append: "追加", redirect: "改向" }

const FOCUS_DETAIL_DELIVERABLE_HEADING = "交付产物"
const FOCUS_DETAIL_DELIVERABLE_EMPTY = "无交付产物"

let detailId = ""
let detailPending = null
let detailLoading = false
const detailQuestionBusy = new Set()
function detailNodes() {
  const doc = typeof document === "undefined" ? null : document
  const get = (id) => (doc === null ? null : doc.getElementById(id))
  return {
    badge: get("focus-detail-badge"),
    agent: get("focus-detail-agent"),
    text: get("focus-detail-text"),
    body: get("focus-detail-body"),
    note: get("focus-detail-note"),
  }
}

export function isFocusDetailOpen() {
  return detailPage() === "focus"
}

export function closeFocusDetail() {
  if (!isFocusDetailOpen()) return false
  disposeFocusDirect()
  return closeDetail()
}

function detailItem(id) {
  const pool = Array.isArray(state.focus) ? state.focus : []
  return pool.find((entry) => entry !== null && typeof entry === "object" && entry.id === id) || null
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

function sectionNode(heading, list) {
  const box = el("section", "focus-detail-section")
  box.append(el("h3", "focus-detail-heading", heading), list)
  return box
}

function clip(text, chars) {
  const flat = oneLine(text)
  return flat.length > chars ? `${flat.slice(0, chars - 1)}…` : flat
}

function originLine(item) {
  const seqs = Array.isArray(item.originSeqs) ? item.originSeqs : []
  if (seqs.length > 0) return `seq ${seqs.join(", ")}`
  return typeof item.source === "string" ? item.source : ""
}

function leaseLine(item) {
  const lease = item.lease
  if (lease === null || typeof lease !== "object" || typeof lease.jobId !== "string") return ""
  const until = lease.until === "" ? "-" : lease.until
  const attempt = lease.attempt === null ? "" : ` · 第 ${lease.attempt} 次`
  return `${lease.jobId} · 至 ${until}${attempt}`
}

function metaRows(item, stageText) {
  const rows = [
    ["状态", `${item.state} · ${FOCUS_DETAIL_LABEL[item.state] || item.state}`],
    ["来源", originLine(item)],
    ["租约", leaseLine(item)],
    ["接力", item.relayCount > 0 ? `${item.relayCount} 轮` : ""],
    ["心跳", heartbeatLine(item)],
    ["目录", typeof item.repo === "string" ? item.repo : ""],
    ["验收", typeof item.accept === "string" ? item.accept : "", true],
    ["卡在", typeof item.why === "string" ? item.why : "", true],
    ["放弃原因", typeof item.reason === "string" ? item.reason : "", true],
    ["阶段", stageText],
    ["检查点", typeof item.checkpoint === "string" ? item.checkpoint : "", true],
    ["更新", typeof item.updatedAt === "string" ? item.updatedAt : ""],
  ]
  return rows.filter(([, value]) => typeof value === "string" && value !== "")
}

function heartbeatLine(item) {
  const renewals = typeof item.watchdogRenewals === "number" && Number.isFinite(item.watchdogRenewals) ? item.watchdogRenewals : 0
  const next = typeof item.nextCheckAt === "string" ? toDate(item.nextCheckAt) : null
  const note = typeof item.watchdogNote === "string" ? clip(item.watchdogNote, FOCUS_DETAIL_STAGE_CHARS) : ""
  if (next === null && renewals <= 0 && note === "") return ""
  const parts = []
  if (next !== null) parts.push(`下次体检 ${timeLabel(next)}`)
  if (renewals > 0) parts.push(`已续 ${renewals} 次`)
  if (note !== "") parts.push(note)
  return parts.join(" · ")
}

function deliveryLine(item) {
  const deliveredAt = typeof item.deliveredAt === "string" ? item.deliveredAt : ""
  if (deliveredAt === "") return ""
  if (item.unread === true) return `未读 · ${deliveredAt}`
  const ackedAt = typeof item.ackedAt === "string" ? item.ackedAt : ""
  return ackedAt === "" ? `已读 · ${deliveredAt}` : `已读 · ${deliveredAt} · ${ackedAt}`
}

function paintDelivery(item) {
  const deliveredAt = typeof item.deliveredAt === "string" ? item.deliveredAt : ""
  const summary = typeof item.noticeSummary === "string" ? item.noticeSummary : ""
  const seq = typeof item.noticeSeq === "number" ? item.noticeSeq : null
  if (deliveredAt === "" && summary === "" && seq === null) return null
  const box = el("div", "focus-detail-delivery")
  if (deliveryLine(item) !== "") box.appendChild(el("p", "focus-detail-delivery-line", deliveryLine(item)))
  if (summary !== "") box.appendChild(el("p", "focus-detail-delivery-summary", summary))
  if (seq !== null) {
    const jump = el("button", "focus-detail-jump", `看对话 · seq ${seq}`)
    jump.type = "button"
    jump.dataset.seq = String(seq)
    jump.addEventListener("click", () => openTimelineAt(seq))
    box.appendChild(jump)
  }
  return sectionNode("交付", box)
}

function paintDeliverable(item) {
  const text = typeof item.deliverable === "string" ? item.deliverable.trim() : ""
  if (item.state !== "done" && text === "") return null
  const box = el("div", text === "" ? "focus-detail-deliverable is-empty" : "focus-detail-deliverable focus-md")
  if (text === "") box.textContent = FOCUS_DETAIL_DELIVERABLE_EMPTY
  else renderProse(box, text)
  return sectionNode(FOCUS_DETAIL_DELIVERABLE_HEADING, box)
}

function stageLine(item) {
  const plan = Array.isArray(item.plan) ? item.plan : []
  if (plan.length === 0) return ""
  const at = plan.findIndex((stage) => stage !== null && typeof stage === "object" && stage.id === item.stage)
  if (at < 0) return `计划 ${plan.length} 步`
  const stage = plan[at]
  const name = typeof stage.title === "string" ? clip(stage.title, FOCUS_DETAIL_STAGE_CHARS) : ""
  const walked = item.state === "done" || (Number(item.relayCount) || 0) > 0
  return walked ? `${at + 1}/${plan.length} ${name}` : name
}

function paintMeta(item) {
  const box = el("dl", "focus-detail-meta")
  for (const [key, value, md] of metaRows(item, stageLine(item))) {
    const detail = el("dd", "focus-detail-value", value)
    if (md === true) {
      detail.classList.add("focus-md")
      renderProse(detail, value)
    }
    box.append(el("dt", "focus-detail-key", key), detail)
  }
  return box.childElementCount === 0 ? null : box
}

function paintPlan(item) {
  const plan = Array.isArray(item.plan) ? item.plan : []
  if (plan.length === 0) return null
  const at = plan.findIndex((stage) => stage !== null && typeof stage === "object" && stage.id === item.stage)
  const list = el("ol", "focus-detail-plan")
  plan.forEach((stage, index) => {
    const name = stage !== null && typeof stage === "object" && typeof stage.title === "string" ? stage.title : ""
    const row = el("li", index === at ? "focus-detail-stage is-now" : "focus-detail-stage", name)
    row.dataset.stage = stage !== null && typeof stage === "object" && stage.id !== undefined ? String(stage.id) : ""
    if (index === at) row.dataset.now = "1"
    list.append(row)
  })
  return sectionNode("计划", list)
}

function evidenceRow(entry) {
  if (typeof entry === "string") {
    const row = el("li", "focus-detail-evidence focus-md", entry)
    renderProse(row, entry)
    return row
  }
  if (entry === null || typeof entry !== "object") return null
  const kind = FOCUS_DETAIL_ATOM.includes(entry.kind) ? entry.kind : ""
  const id = entry.id === undefined || entry.id === null ? "" : String(entry.id).trim()
  if (kind === "" || id === "") return null
  if (kind === "job") {
    const row = el("li", "focus-detail-evidence")
    const open = el("button", "focus-detail-evidence-open is-mono", `job ${id}`)
    open.type = "button"
    open.dataset.jobId = id
    row.append(open)
    return row
  }
  return el("li", "focus-detail-evidence", `proposal ${id}`)
}

function paintEvidence(item) {
  const list = el("ul", "focus-detail-list")
  for (const entry of Array.isArray(item.evidence) ? item.evidence : []) {
    const row = evidenceRow(entry)
    if (row !== null) list.append(row)
  }
  return list.childElementCount === 0 ? null : sectionNode("证据", list)
}

function paintBlocked(item) {
  const refs = Array.isArray(item.blockedBy) ? item.blockedBy : []
  const list = el("ul", "focus-detail-list")
  for (const ref of refs) {
    if (ref === null || typeof ref !== "object") continue
    const met = ref.met === true ? "已满足" : "没满足"
    list.append(el("li", "focus-detail-blocked", `${ref.kind} ${ref.id} · ${met}`))
  }
  const ready = item.ready === false ? "还没解开" : "可以派单"
  list.append(el("li", "focus-detail-blocked", `调度：${ready}`))
  return sectionNode("在等", list)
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
  const state = FOCUS_DETAIL_QUESTION_STATE[question.status] || "已回答"
  const answer = typeof question.answer === "string" ? oneLine(question.answer) : ""
  const said = answer === "" ? state : `${state}：${answer}`
  const line = el("p", "focus-detail-question-answered", `${clip(question.text, FOCUS_DETAIL_QUESTION_CHARS)} · ${said}`)
  line.dataset.questionId = ref.id
  line.dataset.status = String(question.status)
  line.title = answer === "" ? question.text : `${question.text}\n${said}`
  return line
}

function paintQuestions(item) {
  if (item.state === "done" || item.state === "dropped") return null
  const refs = detailQuestionRefs(item)
  if (refs.length === 0) return null
  const open = refs.filter((ref) => detailQuestionWaiting(ref))
  const box = el("div", "focus-detail-questions")
  for (const ref of open) box.append(detailQuestionOpenBox(item, ref))
  for (const ref of refs) {
    if (detailQuestionWaiting(ref)) continue
    box.append(detailQuestionClosedLine(ref))
  }
  return sectionNode(open.length > 0 ? FOCUS_DETAIL_QUESTION_HEADING : FOCUS_DETAIL_QUESTION_CLOSED_HEADING, box)
}

function markDetailAnswer(focusId, questionId, answer) {
  const item = detailItem(focusId)
  if (item === null) return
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
    detailNote(`没答上：${messageOf(error)}`)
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

function paintChildren(item) {
  const kids = Array.isArray(item.children) ? item.children : []
  if (kids.length === 0) return null
  const pool = Array.isArray(state.focus) ? state.focus : []
  const list = el("ul", "focus-detail-list")
  for (const id of kids) {
    const kid = pool.find((entry) => entry !== null && typeof entry === "object" && entry.id === id)
    const state = kid === undefined ? "不在这一页" : kid.state
    const text = kid === undefined ? "" : ` · ${clip(kid.text, FOCUS_DETAIL_TITLE_CHARS)}`
    const row = el("li", "focus-detail-child", `${id} · ${state}${text}`)
    row.dataset.id = String(id)
    list.append(row)
  }
  return sectionNode("子项", list)
}

function paintJobs(item) {
  const jobs = Array.isArray(item.jobs) ? item.jobs : []
  if (jobs.length === 0) return null
  const list = el("ul", "focus-detail-list")
  for (const job of jobs) {
    if (job === null || typeof job !== "object") continue
    const row = el("li", "focus-detail-job")
    const open = el("button", "focus-detail-job-open", `${job.state} · ${clip(job.task, FOCUS_DETAIL_TITLE_CHARS)}`)
    open.type = "button"
    open.dataset.jobId = String(job.id)
    open.title = String(job.task)
    row.append(open)
    list.append(row)
  }
  return sectionNode("在跑的 job", list)
}

function revisionRow(revision) {
  const row = el("li", "focus-detail-revision")
  row.dataset.status = revision.status
  row.dataset.kind = revision.kind
  const head = el("div", "focus-detail-revision-head")
  head.append(
    el("span", "focus-detail-revision-chip", FOCUS_DETAIL_REVISION_LABEL[revision.status] || revision.status),
    el("span", "focus-detail-revision-kind", FOCUS_DETAIL_REVISION_KIND[revision.kind] || revision.kind),
  )
  if (revision.deliveredJobId !== "") head.append(el("span", "focus-detail-revision-job", `job ${revision.deliveredJobId}`))
  if (revision.seq !== null) head.append(el("span", "focus-detail-revision-seq", `seq ${revision.seq}`))
  const text = el("p", "focus-detail-revision-text", revision.text)
  paintMarkdownInline(text, revision.text)
  row.append(head, text)
  return row
}

function paintRevisions(item) {
  const revisions = Array.isArray(item.revisions) ? item.revisions : []
  if (revisions.length === 0) return null
  const list = el("ol", "focus-detail-revisions")
  for (const revision of revisions) list.append(revisionRow(revision))
  return sectionNode("修订", list)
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
    detailNote(`没存上：${messageOf(error)}`)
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
  return FOCUS_DETAIL_LABEL[target] || target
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

function paintMoves(item) {
  const box = el("div", "focus-detail-moves")
  const targets = FOCUS_DETAIL_TARGETS[item.state] || []
  for (const target of targets) box.append(moveButton(item, target))
  if (detailPending === null) return box
  box.append(askNode(detailPending.field, detailPending.target))
  return box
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
  return box.childElementCount === 0 ? null : box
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
  if (nodes.agent !== null) nodes.agent.replaceChildren()
  if (nodes.text !== null) {
    nodes.text.hidden = false
    nodes.text.replaceChildren(skeletonBox(3))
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

function paintDetail() {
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
  if (nodes.badge !== null) {
    nodes.badge.classList.remove("is-skeleton")
    nodes.badge.textContent = FOCUS_DETAIL_LABEL[item.state] || item.state
    nodes.badge.dataset.state = item.state
    nodes.badge.dataset.chip = chipToneOf(item.state)
  }
  const fold = detailTextFold(item)
  if (nodes.agent !== null) nodes.agent.replaceChildren(focusAgentLinkEl(item))
  if (nodes.text !== null) {
    nodes.text.hidden = fold !== null
    if (fold === null) renderProse(nodes.text, item.text)
    else nodes.text.replaceChildren()
  }
  if (nodes.body !== null) {
    const direct = focusDirectSection(item, { onChanged: () => void refreshFocus() })
    const head = [paintMeta(item), paintDeliverable(item), paintQuestions(item), paintDelivery(item), paintPlan(item), paintRevisions(item), paintEvidence(item), paintBlocked(item), paintChildren(item), paintJobs(item)]
    const tail = [amendSection(item), paintMoves(item)]
    const actor = typeof item.actorState === "string" && item.actorState !== ""
    const ordered = actor ? [direct, fold, ...head, ...tail] : [...head, direct, fold, ...tail]
    nodes.body.replaceChildren(...ordered.filter((node) => node !== null))
  }
  detailNote("")
}

function detailTextFold(item) {
  const text = typeof item.text === "string" ? item.text : ""
  if (text.trim().length <= FOCUS_DETAIL_FOLD_CHARS) return null
  const fold = el("details", "ui-fold focus-detail-fold")
  fold.append(el("summary", null, "任务全文"))
  const body = el("div", "ui-fold-body focus-md")
  renderProse(body, text)
  fold.append(body)
  return fold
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
    detailNote(`没存上：${messageOf(error)}`)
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
  detailPending = null
  detailLoading = false
  paintDetail()
  return openDetail("focus", id, () => {
    disposeFocusDirect()
    detailId = ""
    detailPending = null
    detailLoading = false
  })
}

export function openFocusDetailPending(id) {
  const wanted = String(id === undefined || id === null ? "" : id).trim()
  if (wanted === "") return false
  detailId = wanted
  detailPending = null
  detailLoading = true
  paintDetail()
  return openDetail("focus", wanted, () => {
    disposeFocusDirect()
    detailId = ""
    detailPending = null
    detailLoading = false
  })
}

export function openFocusDetail(id) {
  const wanted = String(id === undefined || id === null ? "" : id).trim()
  if (wanted === "") return false
  const item = detailItem(wanted)
  if (item === null && answeredItem(wanted) !== null) return openAnsweredDetail(wanted)
  if (item === null) return false
  detailId = wanted
  detailPending = null
  detailLoading = false
  paintDetail()
  const opened = openDetail("focus", wanted, () => {
    disposeFocusDirect()
    detailId = ""
    detailPending = null
    detailLoading = false
  })
  if (item.unread === true) void acknowledgeOnOpen(wanted)
  return opened
}

async function acknowledgeOnOpen(id) {
  const done = await ackFocusItem(id)
  if (!done || detailId !== id) return
  paintDetail()
}
