import { t, onLocaleChange } from "./i18n.js"
import { FOCUS_API } from "./constants.js"
import { state } from "./store.js"
import { request, messageOf } from "./api.js"
import { chipToneOf } from "./chip.js"
import { closeDetail, detailPage, openDetail, setDetailTitle } from "./work.js"
import { readFocus } from "./focus-read.js"
import { toDate, absoluteTime } from "./time-format.js"
import { el, isComposingEnter } from "./web-utils.js"
import { paintMarkdownInline } from "./markdown.js"
import { refreshFocus, setFocusListRefreshHook } from "./focus.js"
import { focusAgentLinkEl } from "./focus-agent.js"
import { ackFocusItem, openTimelineAt } from "./focus-unread.js"
import { focusStageInfo } from "./focus-stage.js"
import { focusMachineHeaderNodes } from "./focus-machine.js"
import { decorateFocusTag } from "./focus-tag.js"
import { FOCUS_STATE_LABEL, focusStatusLabel } from "./focus-status.js"
import { clearLoading } from "./skeleton.js"
import { paintFocusDetailSkeleton } from "./detail-skeleton.js"
import {
  createDetailViewStream,
  detailData,
  detailTextFold,
  sectionNode,
} from "./focus-detail-info.js"
import { detailRenderKey } from "./focus-detail-diff.js"
import { mergeFetchedDetail } from "./focus-detail-full.js"
import { paintQuestions, hasOpenQuestion, drawerQuestions } from "./focus-detail-questions.js"
import { renderProse } from "./prose.js"
import {
  buildHeadlineMeta,
  closeDeckDrawer,
  disposeDeckLayout,
  isDeckDrawerOpen,
  openDeckDrawer,
  resetDeckState,
  syncDeckDrawer,
  watchDeckLayout,
} from "./focus-deck.js"
import { buildDeckView } from "./focus-deck-view.js"
import { restoreDetailScroll, setDetailScrollId, unwireDetailScroll, wireDetailScroll } from "./focus-detail-scroll.js"
import {
  actorPrimary,
  buildActorControls,
  clearActorPending,
  isActorDetail,
  legacyPrimary,
  resetDeckActions,
  sendActorAction,
} from "./focus-deck-actions.js"
const FOCUS_DETAIL_TARGETS = {
  open: ["doing", "review", "blocked", "dropped"],
  queued: ["open", "dropped"],
  waiting: ["doing", "review", "blocked", "dropped"],
  doing: ["review", "blocked", "open", "dropped"],
  blocked: ["doing", "done", "dropped"],
  stopped: ["open"],
  review: ["done", "open", "blocked"],
  done: ["open"],
  dropped: ["open"],
}

const FOCUS_DETAIL_NEED = { open: "accept", queued: "accept", waiting: "accept", doing: "evidence", review: "", blocked: "why", stopped: "reason", done: "evidence", dropped: "reason" }
let FOCUS_DETAIL_ASK = {
  accept: t("focus.definition-of-done-accept"),
  evidence: t("focus.one-piece-of-evidence-evidence"),
  why: t("focus.why-it-s-stuck-why"),
  reason: t("focus.why-drop-reason"),
}
onLocaleChange(() => { FOCUS_DETAIL_ASK = {
  accept: t("focus.definition-of-done-accept"),
  evidence: t("focus.one-piece-of-evidence-evidence"),
  why: t("focus.why-it-s-stuck-why"),
  reason: t("focus.why-drop-reason"),
} })
let FOCUS_DETAIL_ANSWERED_STATE = { answered: t("focus.answered"), withdrawn: t("focus.withdrawn") }
onLocaleChange(() => { FOCUS_DETAIL_ANSWERED_STATE = { answered: t("focus.answered"), withdrawn: t("focus.withdrawn") } })
let FOCUS_DETAIL_REOPEN = t("focus.reopen")
onLocaleChange(() => { FOCUS_DETAIL_REOPEN = t("focus.reopen") })
let FOCUS_DETAIL_EMPTY = t("focus.please-enter-the-changes-first")
onLocaleChange(() => { FOCUS_DETAIL_EMPTY = t("focus.please-enter-the-changes-first") })
const FOCUS_DETAIL_INPUT_ID = "focus-detail-ask-input"
const FOCUS_AMEND_INPUT_ID = "focus-detail-amend-input"

let detailId = ""
let detailPrev = null
let detailPending = null
let detailLoading = false
onLocaleChange(() => { if (detailId !== "" && detailPage() === "focus") setDetailTitle(t("focus.focus-details")) })
let detailView = {}
let detailStream = null
let detailRenderSig = null
let detailReturnFocus = null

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
    top: get("focus-deck-top"),
    ribbon: get("focus-deck-ribbon"),
    bottom: get("focus-deck-bottom"),
    headmeta: get("focus-deck-headmeta"),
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

function teardownDetailView() {
  disposeDetailStream()
  disposeDeckLayout()
  unwireDetailScroll()
  closeDeckDrawer()
  resetDeckState()
  resetDeckActions()
  const doc = typeof document === "undefined" ? null : document
  if (doc !== null) {
    if (doc.body && doc.body.classList) doc.body.classList.remove("focus-deck-open")
    const aside = typeof doc.getElementById === "function" ? doc.getElementById("aside") : null
    if (aside !== null && typeof aside.removeAttribute === "function") aside.removeAttribute("aria-labelledby")
  }
  setFocusListRefreshHook(null)
}

function resetDetailViewState() {
  disposeDetailStream()
  detailId = ""
  detailPrev = null
  detailPending = null
  detailLoading = false
  detailView = {}
  detailRenderSig = null
}

function restoreDetailFocus() {
  const back = detailReturnFocus
  detailReturnFocus = null
  if (back !== null && typeof back.focus === "function" && back.isConnected !== false) back.focus()
}

function markDetailOpened() {
  setDetailScrollId(detailId)
  const doc = typeof document === "undefined" ? null : document
  if (doc !== null) {
    if (doc.body && doc.body.classList) doc.body.classList.add("focus-deck-open")
    const aside = typeof doc.getElementById === "function" ? doc.getElementById("aside") : null
    if (aside !== null && typeof aside.setAttribute === "function") aside.setAttribute("aria-labelledby", "focus-detail-title")
  }
  setFocusListRefreshHook(() => {
    if (isFocusDetailOpen()) repaintDetailInfo()
  })
  const root = doc === null || typeof doc.getElementById !== "function" ? null : doc.getElementById("focus-detail")
  if (root !== null) watchDeckLayout(root)
  wireDetailScroll()
  const title = detailNodes().title
  if (title !== null && typeof title.focus === "function") title.focus({ preventScroll: true })
}

export function closeFocusDetail() {
  if (!isFocusDetailOpen()) return false
  teardownDetailView()
  detailPrev = null
  detailRenderSig = null
  const closed = closeDetail()
  restoreDetailFocus()
  return closed
}

function detailItem(id) {
  const fetched = state.focusFetched instanceof Map ? state.focusFetched.get(id) : null
  const full = fetched !== null && typeof fetched === "object" ? fetched : null
  for (const pool of [state.focus, state.focusDoneItems]) {
    const found = (Array.isArray(pool) ? pool : []).find((entry) => entry !== null && typeof entry === "object" && entry.id === id)
    if (found) return full === null ? found : mergeFetchedDetail(found, full)
  }
  return full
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

function amendNode() {
  const box = el("form", "focus-detail-amend")
  const input = el("input", "focus-detail-amend-input")
  input.id = FOCUS_AMEND_INPUT_ID
  input.type = "text"
  input.placeholder = t("focus.add-a-requirement")
  input.setAttribute("aria-label", t("focus.additional-requirements"))
  const append = el("button", "c-btn is-secondary focus-detail-amend-send", t("focus.append"))
  append.type = "submit"
  const redirect = el("button", "c-btn is-quiet focus-detail-amend-redirect", t("focus.redirect"))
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
  if (item.state === "done" || item.state === "dropped" || item.state === "stopped" || item.actorState === "stopped") return null
  return sectionNode(t("focus.additional-requirements"), amendNode())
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
    detailNote(t("capabilities.save-failed-0", [messageOf(error)]))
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
  if (target === "open" && (item.state === "done" || item.state === "dropped" || item.state === "stopped" || item.actorState === "stopped")) return FOCUS_DETAIL_REOPEN
  return FOCUS_STATE_LABEL[target] || target
}

function moveButton(item, target) {
  const button = el("button", "c-btn is-secondary focus-detail-move", moveLabel(item, target))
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
  const send = el("button", "c-btn is-secondary focus-detail-ask-send", t("focus.confirm"))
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
  const targets = FOCUS_DETAIL_TARGETS[item.actorState === "stopped" ? "stopped" : item.state] || []
  for (const target of targets) box.append(moveButton(item, target))
  if (detailPending === null) return box
  box.append(askNode(detailPending.field, detailPending.target))
  return sectionNode(t("focus.actions"), box)
}

function answeredStamp(value) {
  return toDate(value) === null ? "" : absoluteTime(value)
}

function answeredMeta(question) {
  const status = typeof question.status === "string" && question.status !== "" ? question.status : "answered"
  const rows = [
    [t("focus.status"), FOCUS_DETAIL_ANSWERED_STATE[status] || t("focus.answered")],
    [t("focus.asked"), answeredStamp(question.askedAt)],
    [status === "withdrawn" ? t("focus.closed") : t("focus.answer"), answeredStamp(question.closedAt)],
    [t("focus.original-focus"), typeof question.focusId === "string" ? question.focusId : ""],
    [t("focus.close-reason"), typeof question.closedReason === "string" ? question.closedReason : ""],
  ]
  return rows.filter(([, value]) => typeof value === "string" && value !== "")
}
function paintAnsweredMeta(question) {
  const box = el("dl", "focus-detail-meta")
  for (const [key, value] of answeredMeta(question)) box.append(el("dt", "focus-detail-key", key), el("dd", "focus-detail-value", value))
  return box.childElementCount === 0 ? null : sectionNode(t("focus.info"), box)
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
      row.append(el("span", "focus-detail-option-flag", t("focus.selected")))
    }
    list.append(row)
  }
  return sectionNode(t("focus.options"), list)
}

function paintAnsweredReply(question) {
  const answer = typeof question.answer === "string" ? question.answer.trim() : ""
  const box = el("div", answer === "" ? "focus-detail-answer" : "focus-detail-answer focus-md")
  if (answer === "") box.textContent = t("focus.no-answer")
  else renderProse(box, answer)
  return sectionNode(t("focus.answer"), box)
}

function clearDeckChrome(nodes) {
  if (nodes.top !== null) nodes.top.replaceChildren()
  if (nodes.ribbon !== null) nodes.ribbon.replaceChildren()
  if (nodes.bottom !== null) nodes.bottom.replaceChildren()
  if (nodes.headmeta !== null) nodes.headmeta.replaceChildren()
}

function detailHost() {
  const doc = typeof document === "undefined" ? null : document
  return doc === null || typeof doc.getElementById !== "function" ? null : doc.getElementById("focus-detail")
}

function paintDetailSkeleton() {
  paintFocusDetailSkeleton()
  detailNote("")
}

function paintAnsweredDetail(question, nodes) {
  clearLoading(detailHost())
  clearDeckChrome(nodes)
  const status = typeof question.status === "string" && question.status !== "" ? question.status : "answered"
  if (nodes.badge !== null) {
    nodes.badge.classList.remove("is-skeleton")
    nodes.badge.textContent = FOCUS_DETAIL_ANSWERED_STATE[status] || t("focus.answered")
    nodes.badge.dataset.state = status
    nodes.badge.dataset.chip = status === "withdrawn" ? "muted" : "ok"
  }
  if (nodes.title !== null) {
    nodes.title.hidden = true
    nodes.title.classList.remove("focus-detail-skeleton-title")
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
  clearLoading(detailHost())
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
    nodes.title.classList.remove("focus-detail-skeleton-title")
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
      if (roleId !== "") role.dataset.roleId = roleId
      if (typeof decorateFocusTag === "function") decorateFocusTag(role, { kind: "role", value: roleLabel, icon: "roles", label: t("focus.role-0", [roleLabel]) })
      parts.push(role)
    }
    parts.push(...focusMachineHeaderNodes(data), focusAgentLinkEl(data))
    nodes.agent.replaceChildren(...parts)
  }
  if (nodes.headmeta !== null) nodes.headmeta.replaceChildren(buildHeadlineMeta(data))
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

function focusOpenQuestion() {
  const doc = typeof document === "undefined" ? null : document
  const box = doc === null || typeof doc.querySelector !== "function" ? null : doc.querySelector("#focus-detail .focus-detail-question[data-status='open']")
  if (box === null) return
  if (typeof box.scrollIntoView === "function") box.scrollIntoView({ block: "center" })
  const target = typeof box.querySelector === "function" ? box.querySelector("input, button") : null
  if (target !== null && typeof target.focus === "function") target.focus()
}
function mergeDetailItem(id, fresh) {
  if (!(state.focusFetched instanceof Map)) state.focusFetched = new Map()
  state.focusFetched.set(id, fresh)
  for (const pool of [state.focus, state.focusDoneItems]) {
    const entry = (Array.isArray(pool) ? pool : []).find((row) => row !== null && typeof row === "object" && row.id === id)
    if (entry === undefined) continue
    const unread = entry.unread
    const ackedAt = entry.ackedAt
    Object.assign(entry, fresh)
    if (unread !== undefined) entry.unread = unread
    if (ackedAt !== undefined) entry.ackedAt = ackedAt
  }
}
async function reloadDetail(id) {
  const fresh = await fetchFocusDetail(id)
  if (detailId !== id) return
  if (fresh !== null) mergeDetailItem(id, fresh)
  paintDetail()
}

async function ackDetail() {
  const id = detailId
  await ackFocusItem(id)
  if (detailId !== id) return
  await reloadDetail(id)
}

async function runActorAction(action, text) {
  const id = detailId
  const value = typeof text === "string" ? text.trim() : ""
  if (action === "drop" && value === "") {
    detailNote(FOCUS_DETAIL_EMPTY)
    return
  }
  detailNote("")
  const result = await sendActorAction(id, action, value)
  if (detailId !== id) return
  if (result.ok !== true) {
    detailNote(t("capabilities.save-failed-0", [result.error]))
    return
  }
  clearActorPending()
  if (result.item !== null) detailView = { ...detailView, ...result.item }
  await refreshFocus()
  if (detailId !== id) return
  await reloadDetail(id)
}
function buildDetailControls(item, data, fx, open) {
  const box = el("div", "fd-controls-stack")
  const amend = amendSection(item)
  if (amend !== null) box.append(amend)
  const prefs = {
    hasOpenQuestion: open,
    onAnswer: focusOpenQuestion,
    onAck: () => void ackDetail(),
    onAction: (action, text) => void runActorAction(action, text),
    rerender: () => paintDetail(),
  }
  const moves = isActorDetail(data) ? buildActorControls(data, prefs) : paintMoves(item, fx.stateChanged)
  if (moves !== null) box.append(moves)
  return box.childElementCount === 0 ? null : box
}
function questionCtx() {
  return {
    note: detailNote,
    isActive: (id) => detailId === id,
    itemOf: detailItem,
    repaint: () => paintDetail(),
    refreshFocus,
  }
}
function detailPrimary(data, item, open) {
  const prefs = {
    hasOpenQuestion: open,
    onAnswer: focusOpenQuestion,
    onAck: () => void ackDetail(),
    onAction: (action, text) => void runActorAction(action, text),
    rerender: () => paintDetail(),
  }
  if (isActorDetail(data)) return actorPrimary(data, prefs)
  return legacyPrimary(data, item, FOCUS_DETAIL_TARGETS[item.actorState === "stopped" ? "stopped" : item.state] || [], {
    hasOpenQuestion: open,
    labelOf: moveLabel,
    onMove: (target) => startMove(target),
    onAck: prefs.onAck,
    onAnswer: prefs.onAnswer,
  })
}

function renderDetailView(item, data, fold, fx, reuseSections) {
  const nodes = detailNodes()
  const open = hasOpenQuestion(item)
  const primary = detailPrimary(data, item, open)
  const controls = buildDetailControls(item, data, fx, open)
  const root = typeof document === "undefined" ? null : document.getElementById("focus-detail")
  if (root !== null && root.dataset) root.dataset.focusId = detailId
  const view = buildDeckView({
    root,
    data,
    item,
    pool: state.focus,
    fold,
    fx,
    reuseSections,
    questions: paintQuestions(item, questionCtx()),
    controls,
    options: {
      primary,
      hasOpenQuestion: open,
      onBack: closeFocusDetail,
      onFields: (trigger) => openDeckDrawer(data, drawerQuestions(item), trigger),
      onJumpSeq: (seq) => openTimelineAt(seq),
      onAck: () => void ackDetail(),
    },
  })
  if (nodes.top !== null) nodes.top.replaceChildren(view.topbar)
  if (nodes.ribbon !== null) nodes.ribbon.replaceChildren(view.ribbon)
  if (nodes.bottom !== null) nodes.bottom.replaceChildren(view.bottom)
  if (nodes.body !== null) nodes.body.replaceChildren(view.deck)
  detailNote("")
  if (isDeckDrawerOpen()) syncDeckDrawer(data, drawerQuestions(item))
  detailRenderSig = detailRenderKey(data, state.focus)
}

function paintDetail() {
  detailRenderSig = null
  const item = detailItem(detailId)
  const nodes = detailNodes()
  if (item === null) {
    const question = answeredItem(detailId)
    if (question === null) {
      if (detailLoading) paintDetailSkeleton()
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
  renderDetailView(item, data, fold, fx, null)
}

function restoreDraftById(doc, id, value) {
  if (value === null || doc === null || typeof doc.getElementById !== "function") return
  const next = doc.getElementById(id)
  if (next !== null) next.value = value
}

function repaintDetailInfo() {
  const item = detailItem(detailId)
  if (item === null) return
  const data = detailData(item, detailView)
  const sig = detailRenderKey(data, state.focus)
  if (sig === detailRenderSig) return
  const doc = typeof document === "undefined" ? null : document
  const active = doc === null ? null : doc.activeElement
  const activeId = active !== null && active !== undefined && typeof active.id === "string" ? active.id : ""
  const amend = doc === null || typeof doc.getElementById !== "function" ? null : doc.getElementById(FOCUS_AMEND_INPUT_ID)
  const ask = doc === null || typeof doc.getElementById !== "function" ? null : doc.getElementById(FOCUS_DETAIL_INPUT_ID)
  const savedAmend = amend === null ? null : amend.value
  const savedAsk = ask === null ? null : ask.value
  const fold = detailTextFold(data)
  const fx = detailTransition(data)
  const nodes = detailNodes()
  paintDetailHeader(data, nodes, fold, fx.stateChanged)
  const oldBox = nodes.body === null || typeof nodes.body.querySelector !== "function" ? null : nodes.body.querySelector(".focus-detail-sections")
  renderDetailView(item, data, fold, fx, oldBox)
  restoreDraftById(doc, FOCUS_AMEND_INPUT_ID, savedAmend)
  restoreDraftById(doc, FOCUS_DETAIL_INPUT_ID, savedAsk)
  if (activeId !== "" && doc !== null && typeof doc.getElementById === "function") {
    const next = doc.getElementById(activeId)
    if (next !== null && typeof next.focus === "function") next.focus()
  }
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
    detailNote(t("capabilities.save-failed-0", [messageOf(error)]))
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
  const opened = openDetail("focus", id, () => {
    teardownDetailView()
    resetDetailViewState()
    restoreDetailFocus()
  }, t("focus.focus-details"))
  if (opened) restoreDetailScroll(id)
  return opened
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
  const opened = openDetail("focus", wanted, () => {
    teardownDetailView()
    resetDetailViewState()
    restoreDetailFocus()
  }, t("focus.focus-details"))
  if (opened) {
    restoreDetailScroll(wanted)
    const root = detailHost()
    if (root !== null) watchDeckLayout(root)
  }
  return opened
}

export function openFocusDetail(id) {
  const wanted = String(id === undefined || id === null ? "" : id).trim()
  if (wanted === "") return false
  const item = detailItem(wanted)
  if (item === null && answeredItem(wanted) !== null) return openAnsweredDetail(wanted)
  if (item === null) return false
  teardownDetailView()
  detailId = wanted
  detailPrev = null
  detailPending = null
  detailLoading = false
  detailView = {}
  detailRenderSig = null
  const doc = typeof document === "undefined" ? null : document
  detailReturnFocus = doc !== null && doc.activeElement && doc.activeElement !== doc.body ? doc.activeElement : null
  paintDetail()
  const opened = openDetail("focus", wanted, () => {
    teardownDetailView()
    resetDetailViewState()
    restoreDetailFocus()
  }, t("focus.focus-details"))
  if (opened) {
    markDetailOpened()
    restoreDetailScroll(wanted)
    if (detailHasActor(item)) startDetailStream(wanted)
    const cached = state.focusFetched instanceof Map ? state.focusFetched.get(wanted) : null
    const current = cached !== null && typeof cached === "object" && typeof cached.updatedAt === "string" && cached.updatedAt === (typeof item.updatedAt === "string" ? item.updatedAt : "")
    if (!current) {
      void fetchFocusDetail(wanted).then((fresh) => {
        if (detailId !== wanted || fresh === null) return
        mergeDetailItem(wanted, fresh)
        repaintDetailInfo()
      })
    }
  }
  return opened
}
