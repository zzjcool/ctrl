import { t, onLocaleChange } from "./i18n.js"
import { createVirtualList } from "./virtual-list.js"
import { FOCUS_API, FOCUS_MAX, QUESTIONS_API } from "./constants.js"
import { state, els } from "./store.js"
import { el, oneLine, setBusy, retryButton } from "./web-utils.js"
import { numberOf } from "./time-format.js"
import { shortJobId, shortTask } from "./workers.js"
import { request, toast, messageOf } from "./api.js"
import { createDisclosure } from "./disclosure.js"
import { installFocusMore } from "./focus-more.js"
import { focusStageEl } from "./focus-stage.js"
import { syncFocusList } from "./focus-sync.js"
import { captureFocusRects, playFocusFlip } from "./focus-flip.js"
import { paintMarkdownInline } from "./markdown.js"
import { renderProse } from "./prose.js"
import { normalizeFocusState, readFocus, readFocusJobs, readFocusParent, readFocusIds, readFocusBlocked } from "./focus-read.js"
import { ackAllUnread, installFocusUnread, reconcileFocusAcks } from "./focus-unread.js"
import { answeredRowEl, deliveredCardEl, doneCardEl, focusAnsweredBlockEl, focusBucketRows, focusCardBandEl, focusCardChipEl, focusCardEl, focusCardStageInfo, focusOrphanAnswered, FOCUS_STATE_LABEL } from "./focus-card.js"
import { fitFocusSkeleton, focusSkeletonCardEl } from "./focus-skeleton.js"
import { ensureFocusDoneForFilter, installFocusDone, refreshFocusDoneHead, renderFocusDoneControls, resetFocusDoneForFilter } from "./focus-done.js"
import { focusSearchView, hideFocusDoneControls, paintFocusSearch, wireFocusSearch } from "./focus-search.js"
import { paintPendingDot } from "./rail-marks.js"
import { clearLoading, markLoading } from "./skeleton.js"
import { loadFocusMachines, wireFocusLocation } from "./focus-location.js"
import { focusFilterItems, focusMachineFilterActive, installFocusMachineFilter, paintFocusFilterEmpty, syncFocusMachineFilter } from "./focus-machine-filter.js"

const FOCUS_NEXT = { open: "doing", queued: "open", waiting: "doing", doing: "done", blocked: "doing", stopped: "open", review: "done", done: "open", dropped: "open", failed: "open" }
const FOCUS_CHAIN_DEPTH = 3
const FOCUS_FINISHED = { done: "已完成", dropped: "已放弃", failed: "已失败" }
onLocaleChange(() => { Object.assign(FOCUS_FINISHED, { done: t("tools.done"), dropped: t("focus.dropped"), failed: t("focus.failed") }) })
const FOCUS_TITLE_CHARS = 60
let answeredFold = null
let focusListRefreshHook = () => {}

export function setFocusListRefreshHook(fn) {
  focusListRefreshHook = typeof fn === "function" ? fn : () => {}
}

function focusTitleFor(text) {
  const line = String(text).split("\n").map((part) => part.trim()).find((part) => part !== "") || ""
  return line.length > FOCUS_TITLE_CHARS ? `${line.slice(0, FOCUS_TITLE_CHARS - 1)}…` : line
}

function isFocusFinished(item) {
  return item !== null && typeof item === "object" && Object.hasOwn(FOCUS_FINISHED, item.state)
}

const expandedFocusJobs = new Set()

function focusJobsEl(item) {
  const wrap = el("div", "focus-jobs")
  const jobs = Array.isArray(item.jobs) ? item.jobs : []
  if (jobs.length === 0) return wrap
  const key = item.id === undefined || item.id === null ? "" : String(item.id)
  const toggle = el("button", "focus-jobs-count", t("focus.0-jobs", [jobs.length]))
  toggle.type = "button"
  const list = el("ul", "focus-job-list")
  for (const job of jobs) {
    const row = el("li", "focus-job-row")
    row.dataset.jobId = job.id
    const idEl = el("button", "focus-job-id is-mono", shortJobId(job.id))
    idEl.type = "button"
    row.append(idEl, el("span", "focus-job-state", job.state), el("span", "focus-job-task", shortTask(job.task)))
    list.appendChild(row)
  }
  wrap.append(toggle, list)
  createDisclosure({
    mode: "hidden",
    nodes: { root: wrap, head: toggle, content: list },
    open: expandedFocusJobs.has(key),
    stopPropagation: true,
    onToggle: (open) => {
      if (key === "") return
      if (open) expandedFocusJobs.add(key)
      else expandedFocusJobs.delete(key)
    },
  })
  return wrap
}

function focusItemEl(item, depth) {
  return focusCardEl(item, depth, focusCardNotes, typeof renderFocus === "function" ? renderFocus : null)
}

function focusGoalEl(item, rerender) {
  const kids = Array.isArray(item.children) ? item.children : []
  if (kids.length === 0) return null
  const goal = el("div", "focus-goal")
  const stored = item.childProgress && typeof item.childProgress === "object" ? item.childProgress : null
  const pool = typeof state === "undefined" || !Array.isArray(state.focus) ? null : state.focus
  let done = 0
  let dropped = 0
  if (pool === null) {
    done = Number(stored === null ? 0 : stored.done) || 0
    dropped = Number(stored === null ? 0 : stored.dropped) || 0
  } else {
    for (const kidId of kids) {
      const kid = pool.find((entry) => entry && entry.id === kidId)
      if (!kid) continue
      if (kid.state === "done") done += 1
      if (kid.state === "dropped") dropped += 1
    }
  }
  const total = pool === null && stored !== null ? Number(stored.total) || kids.length : kids.length
  const count = el("span", "focus-goal-count", `${done}/${total}`)
  goal.append(count)
  if (typeof state !== "undefined" && state !== null) {
    if (!(state.focusCollapsed instanceof Set)) state.focusCollapsed = new Set()
    const collapsed = state.focusCollapsed
    const open = !collapsed.has(item.id)
    const toggle = el("button", "focus-chain-toggle", open ? t("focus.collapse") : t("focus.expand"))
    toggle.type = "button"
    toggle.setAttribute("aria-expanded", open ? "true" : "false")
    toggle.addEventListener("click", (event) => {
      event.stopPropagation()
      if (collapsed.has(item.id)) collapsed.delete(item.id)
      else collapsed.add(item.id)
      if (typeof rerender === "function") rerender()
    })
    goal.append(toggle)
  }
  return goal
}

function focusBlockedEl(item) {
  const refs = Array.isArray(item.blockedBy) ? item.blockedBy.filter((ref) => ref.met !== true) : []
  if (refs.length === 0) return null
  const labelOf = (ref) => {
    if (ref.kind === "condition") return t("focus.condition-0", [shortJobId(ref.id)])
    if (ref.kind === "signal") {
      const wait = /^in (\d+)ms$/u.exec(typeof ref.detail === "string" ? ref.detail : "")
      if (wait) {
        const ms = Number(wait[1])
        if (ms < 3_600_000) return t("focus.in-0-min", [Math.max(1, Math.round(ms / 60_000))])
        if (ms < 86_400_000) return t("focus.in-0-h", [Math.round(ms / 3_600_000)])
        return t("focus.in-0-days", [Math.round(ms / 86_400_000)])
      }
      return shortJobId(ref.id)
    }
    if (ref.kind === "user") return t("focus.your-answer-0", [String(ref.note ?? ref.id ?? "").slice(0, 40)])
    return `${ref.kind} ${shortJobId(ref.id)}`
  }
  const waiting = refs.map((ref) => labelOf(ref)).join(" · ")
  return el("div", "focus-blocked", t("focus.waiting-on-0", [waiting]))
}

function focusNotesEl(item, rerender, withJobs = true, prev) {
  const nodes = item.state === "queued" ? [] : [focusStageEl(item, prev)]
  const goal = focusGoalEl(item, rerender)
  if (goal !== null) nodes.push(goal)
  const blocked = focusBlockedEl(item)
  if (blocked !== null) nodes.push(blocked)
  if (withJobs && Array.isArray(item.jobs) && item.jobs.length > 0) nodes.push(focusJobsEl(item))
  return nodes
}

let focusWorkerNotes = () => null

function wireFocusWorkerNotes(hook) {
  focusWorkerNotes = typeof hook === "function" ? hook : () => null
}

function focusCardNotes(item, rerender, prev) {
  const workers = focusWorkerNotes(item, rerender, prev)
  const nodes = focusNotesEl(item, rerender, workers === null, prev)
  if (workers !== null) nodes.push(workers)
  return nodes
}

const questionBusy = new Set()
const focusDrafts = new Map()

function keepFocusDraft(input, id) {
  if (!id) return
  if (input.value === "") {
    focusDrafts.delete(id)
    return
  }
  const start = typeof input.selectionStart === "number" ? input.selectionStart : input.value.length
  const end = typeof input.selectionEnd === "number" ? input.selectionEnd : start
  focusDrafts.set(id, { value: input.value, start, end })
}

function restoreFocusDraft(input, id) {
  const draft = id ? focusDrafts.get(id) : null
  if (!draft) return
  input.value = draft.value
  if (typeof input.setSelectionRange === "function") input.setSelectionRange(draft.start, draft.end)
}

function focusedDraftId() {
  const active = typeof document === "undefined" ? null : document.activeElement
  const name = active && typeof active.className === "string" ? active.className : ""
  if (!name.split(" ").includes("focus-reply-input")) return ""
  return active.dataset ? String(active.dataset.questionId || "") : ""
}

function focusDraftInput(node, id) {
  if (!id) return
  for (const child of Array.from(node.children || [])) {
    const name = typeof child.className === "string" ? child.className.split(" ") : []
    if (name.includes("focus-reply-input") && child.dataset && child.dataset.questionId === id) {
      const draft = focusDrafts.get(id)
      if (typeof child.focus === "function") child.focus()
      if (draft && typeof child.setSelectionRange === "function") child.setSelectionRange(draft.start, draft.end)
      return
    }
    focusDraftInput(child, id)
  }
}

async function answerQuestion(id, text, button) {
  if (questionBusy.has(id)) return
  questionBusy.add(id)
  setBusy(button, true)
  try {
    await request(`${QUESTIONS_API}/${encodeURIComponent(id)}/answer`, { method: "POST", body: { text } })
    focusDrafts.delete(id)
    if (state.focusRenderNodes instanceof Map) state.focusRenderNodes.clear()
    await refreshFocus({ answered: true })
  } catch (error) {
    toast(t("focus.failed-to-submit-answer-0", [messageOf(error)]))
  } finally {
    questionBusy.delete(id)
    setBusy(button, false)
  }
}

async function withdrawQuestion(id, button) {
  if (questionBusy.has(id)) return
  questionBusy.add(id)
  setBusy(button, true)
  try {
    await request(`${QUESTIONS_API}/${encodeURIComponent(id)}/withdraw`, { method: "POST", body: { reason: t("focus.closed-in-panel") } })
    focusDrafts.delete(id)
    if (state.focusRenderNodes instanceof Map) state.focusRenderNodes.clear()
    await refreshFocus({ answered: true })
  } catch (error) {
    toast(t("focus.failed-to-close-question-0", [messageOf(error)]))
  } finally {
    questionBusy.delete(id)
    setBusy(button, false)
  }
}

function readAnswered(data) {
  const list = data && Array.isArray(data.answered) ? data.answered : []
  const items = []
  for (const entry of list) {
    if (!entry || typeof entry !== "object") continue
    const id = entry.id === undefined || entry.id === null ? "" : String(entry.id).trim()
    const text = typeof entry.text === "string" ? entry.text.trim() : ""
    if (!id || text === "") continue
    if (/^(?:accept 里没有可机器执行的检查|验收里没有线上自证检查|线上自证还没跑过)/u.test(text)) continue
    const title = typeof entry.title === "string" ? entry.title.trim() : ""
    const answer = typeof entry.answer === "string" ? entry.answer.trim() : ""
    const focusId = typeof entry.focusId === "string" ? entry.focusId.trim() : ""
    const options = Array.isArray(entry.options) ? entry.options.filter((option) => typeof option === "string" && option.trim() !== "").map((option) => option.trim()) : []
    const askedAt = typeof entry.askedAt === "string" ? entry.askedAt : ""
    const closedAt = typeof entry.closedAt === "string" ? entry.closedAt : ""
    const closedReason = typeof entry.closedReason === "string" ? entry.closedReason : ""
    const status = typeof entry.status === "string" && entry.status !== "" ? entry.status : "answered"
    const orphan = entry.orphan === true
    const at = closedAt !== "" ? closedAt : askedAt
    items.push({ id, title, text, answer, at, askedAt, closedAt, closedReason, focusId, options, status, orphan })
  }
  return items
}

function toggleAnswered() {
  const fold = answeredDisclosure()
  if (fold !== null) fold.toggle()
}

function answeredDisclosure() {
  if (answeredFold !== null) return answeredFold
  const box = els.focusAnswered
  const toggle = els.focusAnsweredToggle
  const list = els.focusAnsweredList
  if (!box || !toggle || !list) return null
  answeredFold = createDisclosure({
    mode: "hidden",
    nodes: { root: box, head: toggle, content: list },
    onToggle: (open) => {
      if (open) void refreshAnswered()
    },
  })
  return answeredFold
}

function renderAnswered(items) {
  const box = els.focusAnswered
  const rows = Array.isArray(items) ? items : []
  state.answered = rows
  if (!box) return
  const fold = answeredDisclosure()
  const toggle = els.focusAnsweredToggle
  const list = els.focusAnsweredList
  const orphans = focusOrphanAnswered(rows, state.focus)
  box.hidden = orphans.length === 0
  if (list) {
    if (typeof list.replaceChildren === "function") list.replaceChildren()
    else list.textContent = ""
  }
  if (toggle) toggle.textContent = t("focus.0-unassigned-questions", [orphans.length])
  if (fold !== null) {
    if (orphans.length === 0) fold.setOpen(false)
    else fold.sync()
  }
  if (!list || orphans.length === 0) return
  for (const item of orphans) list.appendChild(answeredRowEl(item))
}

async function refreshAnswered() {
  if (!els.focusAnswered) return
  try {
    const items = readAnswered(await request(QUESTIONS_API))
    state.answeredLoaded = true
    state.answered = items
    renderAnswered(items)
  } catch {
    renderAnswered([])
  }
}

function focusAnswerEl(ref) {
  const question = ref.question
  const id = typeof ref.id === "string" ? ref.id.trim() : ""
  const answer = el("div", "focus-answer")
  answer.dataset.questionId = ref.id
  const text = el("div", "focus-question focus-md")
  renderProse(text, question.text)
  answer.appendChild(text)
  const options = Array.isArray(question.options) ? question.options : []
  if (options.length > 0) {
    const bar = el("div", "focus-options")
    for (const option of options) {
      const button = el("button", "focus-option", option)
      button.type = "button"
      button.addEventListener("click", () => void answerQuestion(ref.id, option, button))
      bar.appendChild(button)
    }
    answer.appendChild(bar)
  }
  const form = el("form", "focus-reply")
  const input = document.createElement("input")
  input.type = "text"
  input.className = "focus-reply-input"
  input.maxLength = 4000
  input.autocomplete = "off"
  input.placeholder = options.length > 0 ? t("focus.or-write-your-own-answer") : t("focus.type-an-answer-press-enter-to-submit")
  input.dataset.questionId = id
  for (const type of ["input", "keyup", "select"]) input.addEventListener(type, () => keepFocusDraft(input, id))
  restoreFocusDraft(input, id)
  input.setAttribute("aria-label", t("focus.answer"))
  input.enterKeyHint = "done"
  const send = el("button", "focus-reply-send", t("focus.answer"))
  send.type = "submit"
  const close = el("button", "focus-close", t("focus.don-t-answer-stop-it"))
  close.type = "button"
  close.setAttribute("aria-label", t("focus.don-t-answer-stop-close-this-question-and-dr"))
  form.append(input, send, close)
  form.addEventListener("submit", (event) => {
    event.preventDefault()
    const text = input.value.trim()
    if (text === "") return
    void answerQuestion(ref.id, text, send)
  })
  close.addEventListener("click", () => void withdrawQuestion(ref.id, close))
  answer.appendChild(form)
  return answer
}

function focusWaitEl(item, refs, prev, depth) {
  const answers = (entry) => {
    if (entry.state === "queued") return []
    const nodes = []
    for (const ref of Array.isArray(refs) ? refs : []) nodes.push(focusAnswerEl(ref))
    return nodes
  }
  return focusCardEl(item, depth, focusCardNotes, typeof renderFocus === "function" ? renderFocus : null, prev, answers)
}

function focusChainMoreEl(depth) {
  const level = Number.isFinite(depth) && depth > 0 ? Math.trunc(depth) : FOCUS_CHAIN_DEPTH
  const row = el("li", "focus-chain-more", "…")
  row.dataset.chainDepth = String(level)
  return row
}

function focusChainRows(items) {
  const byId = new Map()
  for (const item of items) byId.set(item.id, item)
  const collapsed = typeof state === "undefined" || !(state.focusCollapsed instanceof Set) ? null : state.focusCollapsed
  const kids = new Map()
  const link = (parentId, child) => {
    const list = kids.get(parentId)
    if (list === undefined) kids.set(parentId, [child])
    else if (!list.includes(child)) list.push(child)
  }
  for (const item of items) {
    for (const id of Array.isArray(item.children) ? item.children : []) {
      const child = byId.get(id)
      if (child === undefined || child.id === item.id) continue
      link(item.id, child)
    }
    const parent = item.parent
    if (!parent || parent === item.id || !byId.has(parent)) continue
    link(parent, item)
  }
  const rows = []
  const seen = new Set()
  const mark = (node) => {
    if (seen.has(node.id)) return
    seen.add(node.id)
    for (const kid of kids.get(node.id) || []) mark(kid)
  }
  const walk = (item, level, root) => {
    if (seen.has(item.id)) return
    seen.add(item.id)
    rows.push({ item, depth: level, root })
    const children = kids.get(item.id) || []
    if (children.length === 0) return
    if (collapsed !== null && collapsed.has(item.id)) {
      for (const child of children) mark(child)
      return
    }
    if (level >= FOCUS_CHAIN_DEPTH) {
      rows.push({ more: true, depth: level, root })
      for (const child of children) mark(child)
      return
    }
    for (const child of children) walk(child, level + 1, root)
  }
  for (const item of items) {
    const parent = item.parent
    if (parent && parent !== item.id && byId.has(parent)) continue
    if (isFocusFinished(item)) continue
    walk(item, 1, item.id)
  }
  for (const item of items) {
    if (seen.has(item.id)) continue
    if (isFocusFinished(item)) continue
    walk(item, 1, item.id)
  }
  return rows
}

function focusChainNode(entry) {
  return entry.more === true ? focusChainMoreEl(entry.depth) : focusItemEl(entry.item, entry.depth)
}

function drawFocusGroup(list, head, label, entries, nodeOf) {
  if (head) {
    head.hidden = entries.length === 0
    head.textContent = label
  }
  if (!list) return
  syncFocusList(list, entries.map((entry, index) => nodeOf(entry, index)), { hidden: entries.length === 0 })
}

const FOCUS_SKELETON_RUN = [0]

const FOCUS_SKELETON_REVIEW = [0]

let focusRetryControl = null

function focusLoadErrorText(error) {
  const status = error && typeof error === "object" ? Number(error.status) : NaN
  const code = error && typeof error === "object" && typeof error.code === "string" ? error.code : ""
  if (code === "timeout") return t("focus.failed-to-load-focus-list-request-timed-out")
  if (status === 401 || status === 403) return t("focus.failed-to-load-focus-list-session-expired-pl")
  if (status === 404) return t("focus.failed-to-load-focus-list-endpoint-not-found")
  if (Number.isFinite(status) && status >= 500) return t("focus.failed-to-load-focus-list-service-temporaril", [status])
  if (Number.isFinite(status) && status > 0) return t("focus.failed-to-load-focus-list-request-incomplete", [status])
  return t("focus.failed-to-load-focus-list-unable-to-reach-th")
}

function focusRetryAsk() {
  state.focusError = false
  state.focusErrorText = ""
  renderFocus()
  void refreshFocus()
}

wireFocusLocation()
installFocusMore(els.focusMore, (entry) => (entry.more === true ? focusChainMoreEl(entry.depth) : focusItemEl(entry.item, entry.depth)), createVirtualList)

installFocusUnread({ renderFocus, refreshFocus })

if (els.focusUnreadAll) els.focusUnreadAll.addEventListener("click", () => void ackAllUnread(els.focusUnreadAll))

installFocusDone({ renderFocus })

wireFocusSearch({ renderFocus })
installFocusMachineFilter({ renderFocus, refreshFocus, ensureDone: ensureFocusDoneForFilter, resetDone: resetFocusDoneForFilter })

function readPreviousFocusCards() {
  const prevCards = new Map()
  for (const list of [els.focusWait, els.focusRun, els.focusQueued, els.focusReview, els.focusList, els.focusUnreadList, els.focusDoneList, els.focusSearchDoneList, els.focusSearchArchiveList, els.focusAnsweredList]) {
    if (!list || !list.children || typeof list.children.length !== "number") continue
    for (const node of Array.from(list.children)) {
      if (!node || typeof node !== "object" || !node.dataset) continue
      const id = node.dataset.id
      if (typeof id !== "string" || id === "") continue
      prevCards.set(id, {
        state: String(node.dataset.state ?? ""),
        percent: String(node.dataset.percent ?? ""),
        stage: String(node.dataset.stage ?? ""),
        unread: String(node.dataset.unread ?? ""),
        open: String(node.dataset.open ?? ""),
      })
    }
  }
  return prevCards
}

function renderFocus() {
  const keepFocus = focusedDraftId(), prevCards = readPreviousFocusCards()
  const flipBefore = typeof captureFocusRects === "function" ? captureFocusRects(els) : null
  const prevOf = (item) => prevCards.get(String(item.id))
  const askRefs = (item) => {
    if (item === null || typeof item !== "object" || item.state !== "blocked" || item.actorState === "stopped" || !Array.isArray(item.blockedBy)) return []
    return item.blockedBy.filter((ref) => ref !== null && typeof ref === "object" && ref.met !== true && ref.kind === "user" && ref.question !== null && typeof ref.question === "object" && (typeof ref.question.status !== "string" || ref.question.status.trim() === "" || ref.question.status.trim() === "open"))
  }
  const nodeCache = state.focusRenderNodes instanceof Map ? state.focusRenderNodes : (state.focusRenderNodes = new Map())
  const usedNodes = new Set(), baseSigs = new Map()
  const baseSig = (item) => { const id = String(item.id), hit = baseSigs.get(id); if (hit !== undefined) return hit; const workers = typeof focusWorkerNotes === "function" && typeof focusWorkerNotes.signature === "function" ? focusWorkerNotes.signature(item) : ""; const collapsed = state.focusCollapsed instanceof Set && state.focusCollapsed.has(id) ? "c" : "o"; const sig = `${JSON.stringify(item)}\u0001${workers}\u0001${collapsed}${expandedFocusJobs.has(id) ? "j" : ""}`; baseSigs.set(id, sig); return sig }
  const cachedNode = (key, item, tail, build) => { const sig = `${baseSig(item)}\u0001${tail}`, hit = nodeCache.get(key), parent = hit && hit.node ? hit.node.parentElement : null; if (hit && hit.sig === sig && !usedNodes.has(hit.node) && parent !== null && parent !== undefined && parent.children && Array.from(parent.children).includes(hit.node)) { usedNodes.add(hit.node); return hit.node } const node = build(); nodeCache.set(key, { sig, node }); usedNodes.add(node); return node }
  const allLive = typeof focusFilterItems === "function" ? focusFilterItems(state.focus) : (Array.isArray(state.focus) ? state.focus : [])
  const search = typeof focusSearchView === "function" ? focusSearchView(state) : null, searching = search !== null
  const allWaiting = allLive.filter((item) => askRefs(item).length > 0), allWaitingIds = new Set(allWaiting.map((item) => item.id))
  const needsHuman = (item) => item !== null && typeof item === "object" && item.state !== "stopped" && item.actorState !== "stopped" && (item.asking === true || ((item.state === "blocked" || item.state === "waiting_human" || item.state === "blocked_user") && Array.isArray(item.blockedBy) && item.blockedBy.some((ref) => ref !== null && typeof ref === "object" && ref.met !== true && ref.kind === "user")))
  const pending = allLive.filter(needsHuman).length
  for (const dot of [els.focusDot, els.panelDot]) if (dot) dot.hidden = pending === 0
  if (typeof paintPendingDot === "function") { paintPendingDot(els.focusDot, pending); paintPendingDot(els.panelDot, pending) }
  if (els.panelToggle) { els.panelToggle.classList.toggle("is-waiting", pending > 0); els.panelToggle.setAttribute("aria-label", pending === 0 ? t("app.navigation") : t("focus.navigation-0-pending", [pending])) }
  const allUnread = allLive.filter((item) => item !== null && typeof item === "object" && item.unread === true && (item.state === "done" || item.state === "dropped" || item.state === "failed") && !allWaitingIds.has(item.id))
  allUnread.sort((left, right) => String(right.deliveredAt ?? "").localeCompare(String(left.deliveredAt ?? "")))
  const live = searching ? search.live : allLive, waiting = searching ? search.waiting : allWaiting, unread = searching ? search.unread : allUnread
  const waitingIds = new Set(waiting.map((item) => item.id)), unreadIds = new Set(unread.map((item) => item.id))
  const queuedIds = new Set(live.filter((item) => item !== null && typeof item === "object" && item.state === "queued").map((item) => item.id))
  const runRoots = new Set(live.filter((item) => item.state === "doing" && !unreadIds.has(item.id)).map((item) => item.id))
  const reviewRoots = new Set(live.filter((item) => item.state === "review" && !unreadIds.has(item.id)).map((item) => item.id))
  const rows = focusChainRows(live.filter((item) => !unreadIds.has(item.id)))
  const shownIds = new Set(rows.filter((entry) => entry.item).map((entry) => entry.item.id))
  const activeIds = new Set(allLive.filter((item) => item !== null && typeof item === "object" && !isFocusFinished(item)).map((item) => item.id))
  const doneLoaded = (typeof focusFilterItems === "function" ? focusFilterItems(state.focusDoneItems) : (Array.isArray(state.focusDoneItems) ? state.focusDoneItems : [])).filter((item) => item !== null && typeof item === "object" && !(item.unread === true && (item.state === "done" || item.state === "dropped" || item.state === "failed")) && !unreadIds.has(item.id) && !shownIds.has(item.id) && !activeIds.has(item.id))
  const doneCount = typeof focusMachineFilterActive === "function" && focusMachineFilterActive() ? doneLoaded.length : (Number.isFinite(Number(state.focusDoneTotal)) ? Math.max(0, Math.trunc(Number(state.focusDoneTotal))) : 0)
  const searchFinished = searching ? search.finished : [], searchArchived = searching ? search.archived : [], totalMatches = searching ? search.total : 0
  const { waitRows, queuedRows, runRows, reviewRows, restRows } = focusBucketRows(rows, waitingIds, queuedIds, runRoots, reviewRoots)
  const limit = Number.isFinite(Number(state.workQueueLimit)) && Number(state.workQueueLimit) >= 1 ? Math.trunc(Number(state.workQueueLimit)) : FOCUS_MAX
  const shown = restRows.slice(0, limit)
  const waitNode = (entry) => entry.more === true ? focusChainMoreEl(entry.depth) : cachedNode(`wait:${entry.item.id}`, entry.item, `wait:${entry.depth}:${askRefs(entry.item).length}`, () => focusWaitEl(entry.item, askRefs(entry.item), prevOf(entry.item), entry.depth))
  const cardNode = (entry) => entry.more === true ? focusChainMoreEl(entry.depth) : cachedNode(`card:${entry.item.id}`, entry.item, `card:${entry.depth}`, () => focusCardEl(entry.item, entry.depth, focusCardNotes, renderFocus, prevOf(entry.item)))
  const restNode = (entry) => entry.more === true ? focusChainMoreEl(entry.depth) : cachedNode(`card:${entry.item.id}`, entry.item, `card:${entry.depth}`, () => focusItemEl(entry.item, entry.depth))
  const running = runRows.filter((entry) => entry.more !== true && entry.item.state === "doing").length, queuedCount = queuedRows.filter((entry) => entry.more !== true && entry.item.state === "queued").length, reviewCount = reviewRows.filter((entry) => entry.more !== true && entry.item.state === "review").length
  const loading = !state.focusLoaded && !state.focusError; if (typeof markLoading === "function" && typeof clearLoading === "function") { if (loading) markLoading(els.focusPanel, t("detail-skeleton.loading-focus")); else clearLoading(els.focusPanel) }
  const runSkeletonNode = (entry, index) => focusSkeletonCardEl(index, { workers: index === 0 })
  const reviewSkeletonNode = (entry, index) => focusSkeletonCardEl(index + 1, { workers: false })
  drawFocusGroup(els.focusWait, els.focusWaitHead, t("focus.waiting-for-you-0", [waiting.length]), waitRows, waitNode)
  if (els.focusWait) focusDraftInput(els.focusWait, keepFocus)
  drawFocusGroup(els.focusRun, els.focusRunHead, loading ? t("focus.running-2") : t("focus.running-0", [running]), loading ? FOCUS_SKELETON_RUN : runRows, loading ? runSkeletonNode : cardNode)
  drawFocusGroup(els.focusQueued, els.focusQueuedHead, loading ? t("focus.queued-2") : t("focus.queued-0", [queuedCount]), loading ? [] : queuedRows, cardNode)
  drawFocusGroup(els.focusReview, els.focusReviewHead, loading ? t("focus.needs-review-2") : t("focus.needs-review-0", [reviewCount]), loading ? FOCUS_SKELETON_REVIEW : reviewRows, loading ? reviewSkeletonNode : cardNode)
  if (loading) fitFocusSkeleton(els.focusRun, els.focusReview, els.focusPanel, true)
  syncFocusList(els.focusList, shown.map((entry) => restNode(entry)))
  els.focusMore?.syncMore?.(restRows, shown.length); els.focusMore.hidden = restRows.length <= shown.length
  els.focusMore.textContent = restRows.length > shown.length ? t("focus.0-more-hidden-below-panel-shows-up-to-1", [restRows.length - shown.length, limit]) : ""
  if (els.focusUnreadTitle) els.focusUnreadTitle.textContent = t("focus.just-delivered-unread-0", [unread.length])
  if (els.focusUnreadHead) els.focusUnreadHead.hidden = unread.length === 0
  if (els.focusUnreadList) syncFocusList(els.focusUnreadList, unread.map((item) => cachedNode(`unread:${item.id}`, item, "delivered", () => deliveredCardEl(item, focusCardNotes, renderFocus, prevOf(item)))), { hidden: unread.length === 0 })
  if (searching) { if (typeof hideFocusDoneControls === "function") hideFocusDoneControls() } else { renderFocusDoneControls(doneLoaded, doneCount, (item) => doneCardEl(item, focusCardNotes, renderFocus, prevOf(item))) }
  state.focusWaiting = pending; state.focusUnread = allUnread.length
  if (typeof state.onFocusTally === "function") state.onFocusTally()
  const panelHasContent = shown.length + waitRows.length + queuedRows.length + runRows.length + reviewRows.length + unread.length + doneCount > 0 || state.focusError || !state.focusLoaded
  els.focusEmpty.hidden = panelHasContent
  if (typeof paintFocusFilterEmpty === "function") paintFocusFilterEmpty(els, panelHasContent)
  if (typeof paintFocusSearch === "function") paintFocusSearch({ query: search ? search.query : "", total: totalMatches, finished: searchFinished, archived: searchArchived, loaded: state.focusLoaded, error: state.focusError, cardFor: (item, origin) => cachedNode(`search:${origin}:${item.id}`, item, `search:${origin}`, () => doneCardEl(item, focusCardNotes, renderFocus, prevOf(item))) })
  els.focusError.hidden = !state.focusError
  if (state.focusError && els.focusError) { focusRetryControl = focusRetryControl ?? retryButton(focusRetryAsk); const message = el("span", "focus-error-text", state.focusErrorText || t("focus.failed-to-load-focus-list-please-try-again-l")); els.focusError.replaceChildren(message, focusRetryControl) }
  const liveSet = new Set(allLive.map((entry) => String(entry.id)))
  for (const id of expandedFocusJobs) if (!liveSet.has(id)) expandedFocusJobs.delete(id)
  if (typeof renderAnswered === "function") renderAnswered(state.answered)
  if (flipBefore !== null && typeof playFocusFlip === "function") playFocusFlip(flipBefore, els)
}

let focusBusy = false, focusPending = ""

async function refreshFocus(options) {
  const answeredMode = options !== null && typeof options === "object" ? options.answered : undefined
  const skipAnswered = answeredMode === false
  const forceAnswered = answeredMode === true
  if (focusBusy) {
    if (forceAnswered) {
      void refreshAnswered()
      focusPending = "skip"
    } else if (skipAnswered) {
      focusPending = "skip"
    } else if (focusPending === "") {
      focusPending = "refresh"
    }
    return false
  }
  focusBusy = true
  try {
    const beforeSig = typeof state.focusPayloadSig === "string" ? state.focusPayloadSig : ""
    const defaultNeed = state.answeredLoaded !== true || (Array.isArray(state.answered) && state.answered.length > 0)
    let answeredStarted = false
    let answeredTask = null
    if (!skipAnswered && (forceAnswered || defaultNeed)) {
      answeredStarted = true
      answeredTask = refreshAnswered()
    }
    const requestedAt = Date.now()
    const data = await request(`${FOCUS_API}?view=panel&finished=0`)
    const parsed = readFocus(data)
    const items = parsed !== null && typeof reconcileFocusAcks === "function" ? reconcileFocusAcks(parsed, requestedAt) : parsed
    if (!items) {
      state.focusError = true
      state.focusErrorText = t("focus.failed-to-load-focus-list-invalid-response-f")
      state.focusPayloadSig = ""
      renderFocus()
      return false
    }
    const payloadSig = `${JSON.stringify(items)}\u0001${String(data && data.unreadCount)}\u0001${String(data && data.finishedTotal)}\u0001${String(data && data.workQueueLimit)}`
    if (!skipAnswered && !answeredStarted && payloadSig !== beforeSig) {
      answeredStarted = true
      answeredTask = refreshAnswered()
    }
    const lists = [els.focusWait, els.focusRun, els.focusQueued, els.focusReview, els.focusList, els.focusUnreadList, els.focusDoneList, els.focusSearchDoneList, els.focusSearchArchiveList]
    const emptyDom = items.length > 0 && lists.every((list) => !list || !list.children || list.children.length === 0)
    const staleRoll = lists.some((list) => list && list.children && Array.from(list.children).some((node) => node && node.dataset && node.dataset.roll !== undefined))
    const unchanged = state.focusLoaded === true && state.focusError !== true && state.focusPayloadSig === payloadSig && !emptyDom && !staleRoll
    state.focus = items
    const counted = numberOf(data && data.unreadCount)
    if (counted !== null) state.focusUnread = Math.max(0, Math.trunc(counted))
    const finishedTotal = numberOf(data && data.finishedTotal)
    state.focusDoneTotal = finishedTotal !== null ? Math.max(0, Math.trunc(finishedTotal)) : items.filter((item) => isFocusFinished(item) && !(item.unread === true && (item.state === "done" || item.state === "dropped" || item.state === "failed"))).length
    state.workQueueLimit = numberOf(data && data.workQueueLimit) ?? undefined
    state.focusLoaded = true
    state.focusError = false
    state.focusErrorText = ""
    state.focusPayloadSig = payloadSig
    if (typeof loadFocusMachines === "function") { await loadFocusMachines(); if (typeof syncFocusMachineFilter === "function") syncFocusMachineFilter() }
    if (answeredTask !== null) await answeredTask
    if (!unchanged) renderFocus()
    try {
      focusListRefreshHook()
    } catch {}
    if (typeof state.focusSearchLoadHistory === "function") void state.focusSearchLoadHistory()
    if ((typeof state.focusQuery !== "string" || state.focusQuery.trim() === "") && typeof refreshFocusDoneHead === "function") void refreshFocusDoneHead()
    return true
  } catch (error) {
    state.focusError = true
    state.focusErrorText = focusLoadErrorText(error)
    state.focusPayloadSig = ""
    renderFocus()
    return false
  } finally {
    focusBusy = false
    if (focusPending) {
      const pendingMode = focusPending
      focusPending = ""
      if (pendingMode === "skip") void refreshFocus({ answered: false })
      else void refreshFocus()
    }
  }
}

function parseFocusInput(raw, now) {
  const stamp = (date) => {
    const two = (value) => String(value).padStart(2, "0")
    return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}T${two(date.getHours())}:${two(date.getMinutes())}:00`
  }
  const waitDate = (text, base) => {
    const day = /^(\d{1,2})(?:号|日)(?:\s*(\d{1,2})(?:点|时|:|：)(\d{2})?)?$/u.exec(text)
    const clock = /^(?:今天|明天|后天)?\s*(\d{1,2})(?:点|时|:|：)(\d{2})?$/u.exec(text)
    const match = day || clock
    if (!match) return null
    const date = new Date(base.getTime())
    date.setSeconds(0, 0)
    if (day) {
      const wanted = Number(day[1])
      date.setDate(1)
      if (wanted < base.getDate()) date.setMonth(date.getMonth() + 1)
      date.setDate(wanted)
    } else if (text.startsWith(t("focus.tomorrow"))) {
      date.setDate(date.getDate() + 1)
    } else if (text.startsWith(t("focus.day-after-tomorrow"))) {
      date.setDate(date.getDate() + 2)
    }
    date.setHours(Number(match[day ? 2 : 1] ?? 9), Number(match[day ? 3 : 2] ?? 0), 0, 0)
    if (date.getTime() <= base.getTime()) date.setDate(date.getDate() + 1)
    return date
  }
  const clean = oneLine(raw)
  if (!clean) return null
  const split = /^(.*?)(?:，|,|\s+)等到\s*(\S.*?)$/u.exec(clean)
  if (split) {
    const date = waitDate(split[2].trim(), now instanceof Date ? now : new Date())
    if (!date) return { error: t("focus.couldn-t-parse-time-0-use-formats-like-the-3", [split[2].trim()]) }
    return {
      text: split[1].trim(),
      state: "blocked",
      blocked_by: [{ kind: "signal", name: "wait", until: stamp(date) }],
    }
  }
  const confirm = /^(.*?)(?:，|,|\s+)等\s*(\S.*?)确认$/u.exec(clean)
  if (confirm) {
    return { text: confirm[1].trim(), state: "blocked", blocked_by: [{ kind: "user", note: confirm[2].trim() }] }
  }
  const ref = /^(.*?)(?:，|,|\s+)等\s*(job|focus|提案|proposal)\s+(\S+)$/u.exec(clean)
  if (ref) {
    const kind = ref[2] === "job" ? "job" : ref[2] === "focus" ? "focus" : "proposal"
    return { text: ref[1].trim(), state: "blocked", blocked_by: [{ kind, id: ref[3] }] }
  }
  return { text: clean }
}

let focusEnterHandled = false
let focusComposedEnter = false

function focusEnterKey(event) {
  return event.key === "Enter" || event.keyCode === 13
}

function submitFocusForm(event) {
  if (event && typeof event.preventDefault === "function") event.preventDefault()
  focusEnterHandled = true
  void addFocus(els.focusInput.value)
}

function noteFocusComposition(event) {
  if (focusEnterKey(event) && (event.isComposing || event.keyCode === 229)) focusComposedEnter = true
}

function focusFieldKey(event) {
  if (!focusEnterKey(event)) return
  if (event.isComposing || event.keyCode === 229) return
  if (focusComposedEnter) {
    focusComposedEnter = false
    return
  }
  if (focusEnterHandled) {
    focusEnterHandled = false
    return
  }
  if (els.focusForm && typeof els.focusForm.requestSubmit === "function") els.focusForm.requestSubmit()
}

async function addFocus(text) {
  const parsed = parseFocusInput(text, new Date())
  if (!parsed) return
  if (parsed.error) {
    toast(parsed.error)
    return
  }
  if (!parsed.text) {
    toast(t("focus.enter-what-to-do-and-when-to-wait-until-firs"))
    return
  }
  const roleSelect = els.focusRole
  const roleValue = roleSelect && typeof roleSelect.value === "string" ? roleSelect.value.trim() : ""
  const machineSelect = els.focusMachine
  const machineValue = machineSelect && typeof machineSelect.value === "string" ? machineSelect.value.trim() : ""
  const cwdInput = els.focusCwd
  const cwd = cwdInput && typeof cwdInput.value === "string" ? cwdInput.value.trim() : ""
  const actorPath = roleValue !== "" || cwd !== "" || (machineValue !== "" && machineValue !== "local")
  const body = actorPath
    ? {
        title: focusTitleFor(parsed.text),
        goal: parsed.text,
        stages: [t("focus.default-stage-0"), t("focus.default-stage-1")],
        machine: machineValue === "" ? "local" : machineValue,
        ...(roleValue === "" ? {} : { role: roleValue }),
        ...(cwd === "" ? {} : { cwd }),
      }
    : { text: parsed.text, title: focusTitleFor(parsed.text) }
  if (!actorPath && parsed.state) body.state = parsed.state
  if (!actorPath && parsed.blocked_by) body.blocked_by = parsed.blocked_by
  try {
    await request(FOCUS_API, { method: "POST", body })
    els.focusInput.value = ""
    await refreshFocus()
  } catch (error) {
    toast(t("focus.failed-to-create-focus-0", [messageOf(error)]))
  }
}

export function refreshFocusChoices() {
  return loadFocusMachines(true)
}

export { FOCUS_TITLE_CHARS, focusTitleFor, focusLoadErrorText, wireFocusWorkerNotes, focusCardNotes, FOCUS_NEXT, FOCUS_CHAIN_DEPTH, FOCUS_FINISHED, FOCUS_STATE_LABEL, isFocusFinished, normalizeFocusState, readFocusJobs, readFocusParent, readFocusIds, readFocusBlocked, readFocus, expandedFocusJobs, focusJobsEl, focusItemEl, questionBusy, focusDrafts, keepFocusDraft, restoreFocusDraft, focusedDraftId, focusDraftInput, answerQuestion, withdrawQuestion, focusAnswerEl, focusWaitEl, focusChainMoreEl, focusChainRows, renderFocus, focusBusy, refreshFocus, readAnswered, answeredRowEl, toggleAnswered, renderAnswered, refreshAnswered, parseFocusInput, focusEnterHandled, focusComposedEnter, focusEnterKey, submitFocusForm, noteFocusComposition, focusFieldKey, addFocus }
