import { api, toast, messageOf } from "./api.js"
import { numberOf, toDate, dayKey, dayLabel, timeLabel } from "./time-format.js"
import { NEAR_TOP_PX, TAIL } from "./constants.js"
import { state, els } from "./store.js"
import { invalidatePillAnchor, scheduleStickToBottom, scrollToBottom, stopStickToBottom, updateJumpPill } from "./scroll.js"
import { el, setBusy } from "./web-utils.js"
import { attachmentBytes, splitImageMarkers } from "./images.js"
import { appendTextWithJobLinks, callInto, createCardFor, imageThumb, resultInto, scheduleTaskMeasure } from "./cards.js"
import { renderProse } from "./prose.js"
import { THINKING_LABEL_SETTLED, thinkingBlock } from "./thinking.js"
import { claimOptimisticUser, clearPartial, partialHold } from "./composer-queue.js"
import { focusNoticeGroupRow, focusNoticeRow, noticeFields } from "./notice-card.js"
import { noteFocusNotice } from "./unread-notify.js"
import { landingArrivals, proseArrive } from "./arrival.js"
import { TIMELINE_WINDOW, pruneTimeline } from "./timeline-window.js"
import { skeletonBox } from "./skeleton.js"

let updateHead = () => {}

const VIEW_IMAGE_NOTE = "助手自己用 view_image 读取的图片 · 不是你发送的"

let showProblem = () => {}

let clearProblem = () => {}

let revealTimelineStatus = () => {}

async function loadTail({ scroll = true } = {}) {
  try {
    const data = await api(`/events?tail=${TAIL}&view=conversation`)
    const total = numberOf(data && data.total)
    if (total !== null) state.eventCount = Math.max(state.eventCount, total)
    const events = Array.isArray(data && data.events) ? data.events : []
    appendEvents(events)
    clearProblem()
    if (scroll && state.stickToBottom) scrollToBottom()
  } catch (error) {
    showProblem(`拉不到会话：${messageOf(error)}`)
  }
}

async function loadEarlier() {
  if (state.loadingEarlier || state.oldest === null || state.oldest <= 0) return
  const before = state.oldest
  state.loadingEarlier = true
  updateLoadEarlier()
  const offset = els.timeline.scrollHeight - els.timeline.scrollTop
  const pending = el("div", "load-earlier-pending")
  pending.appendChild(skeletonBox(3))
  els.timeline.insertBefore(pending, els.loadWrap)
  try {
    const data = await api(`/events?before=${before}&tail=${TAIL}&view=conversation`)
    const events = Array.isArray(data && data.events) ? data.events : []
    const total = numberOf(data && data.total)
    if (total !== null) state.eventCount = Math.max(state.eventCount, total)
    if (!events.length) state.exhausted = true
    else prependEvents(events)
    if (state.oldest === null || state.oldest >= before) state.exhausted = true
    pending.remove()
    els.timeline.scrollTop = els.timeline.scrollHeight - offset
  } catch (error) {
    toast(`加载更早失败：${messageOf(error)}`)
  } finally {
    pending.remove()
    state.loadingEarlier = false
    updateLoadEarlier()
    updateHead()
  }
}

export function separator(date, day) {
  const box = el("div", "sep")
  box.dataset.sep = day
  box.appendChild(el("span", "sep-label", dayLabel(date)))
  box.appendChild(el("span", "sep-rule", ""))
  return box
}

export function userLine(body, prose) {
  const line = el("p", "user-text")
  line.appendChild(el("span", "user-mark", "›"))
  appendTextWithJobLinks(line, prose)
  body.appendChild(line)
}

export function paintMessage(body, text, paintText) {
  const parsed = splitImageMarkers(text)
  if (parsed.text) paintText(body, parsed.text)
  if (parsed.images.length > 0) {
    const strip = el("div", "user-images")
    for (const file of parsed.images) strip.appendChild(imageThumb(file, attachmentBytes(file)))
    body.appendChild(strip)
  }
  return Boolean(parsed.text) || parsed.images.length > 0
}

function buildUserRow(row, body, data) {
  if (data.kind === "job") return false
  const text = String(data.text ?? "")
  if (!text.trim()) return false
  if (data.kind === "view_image") {
    if (!paintViewImage(body, text)) return false
    row.classList.add("row-tool", "row-view-image")
    return true
  }
  if (text.startsWith("[ctrl]")) {
    row.classList.add("row-system")
    const line = el("p", "system-text")
    line.appendChild(el("span", "system-mark"))
    appendTextWithJobLinks(line, text.slice(6).trim())
    body.appendChild(line)
    return true
  }
  row.classList.add("row-user")
  return paintMessage(body, text, userLine)
}

function paintViewImage(body, text) {
  const parsed = splitImageMarkers(text)
  if (parsed.images.length === 0) return false
  const block = el("details", "view-image-block")
  const summary = el("summary", "view-image-summary")
  summary.appendChild(el("span", "view-image-name", "view_image"))
  summary.appendChild(el("span", "view-image-note", VIEW_IMAGE_NOTE))
  block.appendChild(summary)
  const strip = el("div", "view-image-images")
  for (const file of parsed.images) strip.appendChild(imageThumb(file, attachmentBytes(file)))
  block.appendChild(strip)
  body.appendChild(block)
  return true
}

export function buildRow(event) {
  const callIds = []
  const date = toDate(event.ts) || new Date()
  const type = String(event.type || "")
  const data = event.data && typeof event.data === "object" ? event.data : {}

  const row = el("div", "row")
  row.dataset.type = type
  const time = document.createElement("time")
  time.className = "row-time"
  time.dateTime = date.toISOString()
  time.textContent = timeLabel(date)
  const body = el("div", "row-body")
  row.append(body, time)

  switch (type) {
    case "user_message": {
      if (!buildUserRow(row, body, data)) return null
      break
    }
    case "assistant_message": {
      const text = String(data.text ?? "")
      const raw = typeof data.thinking === "string" ? data.thinking : ""
      const thinking = raw.trim() === "" ? "" : raw
      const live = state.thinkingEl
      const liveAt = live && typeof live.turnKey === "string" ? Date.parse(live.turnKey) : Number.NaN
      const at = toDate(event.ts)
      const liveOwns = live !== null && (!Number.isFinite(liveAt) || (at !== null && at.getTime() >= liveAt))
      if (!text.trim() && (thinking === "" || (liveOwns && Number.isFinite(liveAt)))) return null
      row.classList.add("row-agent")
      paintMessage(body, text, renderProse)
      if (thinking !== "" && !liveOwns) {
        body.insertBefore(thinkingBlock(thinking, THINKING_LABEL_SETTLED).block, body.firstElementChild ?? null)
      }
      break
    }
    case "tool_call": {
      const callId = String(data.callId ?? "")
      const existing = callId ? state.tools.get(callId) : null
      if (existing) {
        callInto(existing, data, event.ts)
        return null
      }
      const card = createCardFor(data.name)
      callInto(card, data, event.ts)
      if (callId) {
        state.tools.set(callId, card)
        callIds.push(callId)
      }
      row.classList.add("row-tool")
      body.appendChild(card.root)
      break
    }
    case "tool_result": {
      const callId = String(data.callId ?? "")
      const existing = callId ? state.tools.get(callId) : null
      if (existing) {
        resultInto(existing, data, event.ts)
        return null
      }
      const card = createCardFor(data.name)
      if (callId) {
        state.tools.set(callId, card)
        callIds.push(callId)
      }
      resultInto(card, data, event.ts)
      row.classList.add("row-tool")
      body.appendChild(card.root)
      break
    }
    case "error": {
      row.classList.add("row-error")
      if (data.fatal === true) row.classList.add("is-fatal")
      const line = el("div", "err-line")
      line.appendChild(el("span", "err-mark", data.fatal === true ? "!" : "⚠"))
      line.appendChild(el("span", "err-text", String(data.message ?? "")))
      body.appendChild(line)
      break
    }
    case "compaction": {
      row.classList.add("row-note")
      const kept = numberOf(data.firstKeptSeq)
      const line = el("div", "note-line", kept === null ? "上下文已压缩" : `上下文已压缩 · 保留自 seq ${kept}`)
      if (typeof data.summary === "string" && data.summary) line.title = data.summary
      body.appendChild(line)
      break
    }
    default:
      return null
  }

  return { seq: event.seq, date, day: dayKey(date), el: row, callIds }
}

export function recordOf(event) {
  if (!event || typeof event !== "object") return null
  const seq = numberOf(event.seq)
  if (seq === null || state.seen.has(seq)) return null
  state.seen.add(seq)
  try {
    if (event.type === "focus_notice") {
      const record = focusNoticeRow(event)
      if (record === null) return null
      noteFocusNotice({ ...noticeFields(event.data), seq })
      return record
    }
    return markRowSeq(buildRow(event), seq)
  } catch {
    return null
  }
}

function markRowSeq(record, seq) {
  const node = record === null ? null : record.el
  if (node !== null && node !== undefined && node.dataset) node.dataset.seq = String(Math.trunc(seq))
  return record
}

export function noteCursors(events) {
  for (const event of events) {
    if (!event || typeof event !== "object") continue
    const seq = numberOf(event.seq)
    if (seq !== null) {
      state.since = Math.max(state.since, seq + 1)
      if (state.oldest === null || seq < state.oldest) state.oldest = seq
    }
    if (typeof event.ts === "string" && event.ts) {
      const incoming = toDate(event.ts)
      const current = toDate(state.lastActivity)
      if (incoming && (!current || incoming.getTime() > current.getTime())) state.lastActivity = event.ts
    }
  }
  if (state.oldest !== null) state.eventCount = Math.max(state.eventCount, state.since)
}

export function appendEvents(events, options) {
  const records = []
  for (const event of events) {
    const record = recordOf(event)
    if (!record) continue
    if (claimOptimisticUser(event, record)) continue
    records.push(record)
  }
  noteCursors(events)
  if (!records.length) return
  const streamed = Boolean(state.partialEl)
  const settled = records.some((record) => record.el && record.el.dataset && record.el.dataset.type === "assistant_message")
  if (settled && (partialHold.text() !== "" || !(state.turn && state.turn.running))) clearPartial(true)
  const kept = []
  for (const record of records) {
    const notice = record && typeof record === "object" && record.notice && Array.isArray(record.notice.entries) ? record.notice : null
    if (notice === null) {
      kept.push(record)
      continue
    }
    const previous = lastNoticeOf(kept)
    if (previous !== null && sameNoticeFocus(previous, record)) {
      const at = kept.lastIndexOf(previous)
      const merged = mergeNoticeRecords(previous, record)
      if (at >= 0) kept.splice(at, 1)
      kept.push(merged)
      continue
    }
    if (previous !== null) {
      kept.push(record)
      continue
    }
    const existing = lastNoticeOf(state.rows)
    if (existing !== null && sameNoticeFocus(existing, record)) {
      removeRowRecord(state.rows, existing)
      kept.push(mergeNoticeRecords(existing, record))
    } else {
      kept.push(record)
    }
  }
  if (!kept.length) return
  let prevDay = state.rows.length ? state.rows[state.rows.length - 1].day : null
  for (const record of kept) {
    if (record.day !== prevDay) els.rows.appendChild(separator(record.date, record.day))
    els.rows.appendChild(record.el)
    prevDay = record.day
  }
  for (const record of kept) state.rows.push(record)
  if (options && options.arrive === true) proseArrive(landingArrivals(kept, streamed))
  invalidatePillAnchor()
  if (!state.stickToBottom) {
    state.pendingNewCount += kept.length
    updateJumpPill()
  }
  scheduleTaskMeasure()
  scheduleStickToBottom()
}

function noticeOfRecord(record) {
  if (!record || typeof record !== "object") return null
  const notice = record.notice
  if (!notice || typeof notice !== "object" || !Array.isArray(notice.entries)) return null
  return notice
}

function focusIdOfRecord(record) {
  const notice = noticeOfRecord(record)
  return notice !== null && typeof notice.focusId === "string" ? notice.focusId : ""
}

function lastNoticeOf(records) {
  if (!Array.isArray(records)) return null
  for (let index = records.length - 1; index >= 0; index -= 1) {
    if (noticeOfRecord(records[index]) !== null) return records[index]
  }
  return null
}

function firstNoticeOf(records) {
  if (!Array.isArray(records)) return null
  for (const record of records) {
    if (noticeOfRecord(record) !== null) return record
  }
  return null
}

function sameNoticeFocus(previous, incoming) {
  const focusId = focusIdOfRecord(previous)
  return focusId !== "" && focusId === focusIdOfRecord(incoming)
}

function mergeNoticeRecords(previous, incoming) {
  const priorEntries = noticeOfRecord(previous).entries
  const nextEntries = noticeOfRecord(incoming).entries
  const merged = focusNoticeGroupRow(priorEntries.concat(nextEntries))
  return merged === null ? incoming : merged
}

function mergeNoticeIntoList(kept, record) {
  const previous = lastNoticeOf(kept)
  if (previous === null || !sameNoticeFocus(previous, record)) return false
  const at = kept.lastIndexOf(previous)
  const merged = mergeNoticeRecords(previous, record)
  if (at >= 0) kept.splice(at, 1)
  kept.push(merged)
  return true
}

function elementSibling(node, step) {
  if (!node) return null
  const parent = node.parentElement || node.parentNode
  const children = parent && parent.children
  if (children && typeof children.length === "number") {
    let index = -1
    for (let cursor = 0; cursor < children.length; cursor += 1) {
      if (children[cursor] === node) {
        index = cursor
        break
      }
    }
    if (index >= 0) return children[index + step] || null
  }
  return step < 0 ? node.previousElementSibling || null : node.nextElementSibling || null
}

function hasClass(node, name) {
  return Boolean(node && node.classList && typeof node.classList.contains === "function" && node.classList.contains(name))
}

function removeNode(node) {
  if (!node) return
  if (typeof node.remove === "function") {
    node.remove()
    return
  }
  const parent = node.parentNode || node.parentElement
  if (parent && typeof parent.removeChild === "function") parent.removeChild(node)
}

function removeRowRecord(rows, record) {
  const node = record && record.el
  const previous = elementSibling(node, -1)
  const next = elementSibling(node, 1)
  removeNode(node)
  if (hasClass(previous, "sep") && (next === null || hasClass(next, "sep"))) removeNode(previous)
  const list = Array.isArray(rows) ? rows : []
  const at = list.indexOf(record)
  if (at >= 0) list.splice(at, 1)
}

function replaceRowRecord(rows, previous, next) {
  const list = Array.isArray(rows) ? rows : []
  const at = list.indexOf(previous)
  if (at >= 0) list[at] = next
  const oldNode = previous && previous.el
  const newNode = next && next.el
  const parent = oldNode && (oldNode.parentElement || oldNode.parentNode)
  if (!parent || !newNode || typeof parent.insertBefore !== "function") return
  parent.insertBefore(newNode, oldNode)
  removeNode(oldNode)
}

function firstElementOf(parent) {
  if (!parent) return null
  if (parent.firstElementChild) return parent.firstElementChild
  const children = parent.children
  if (children && typeof children.length === "number" && children.length > 0) return children[0] || null
  return null
}

function mergePrependRecords(records) {
  const kept = []
  for (const record of records) {
    if (noticeOfRecord(record) === null) {
      kept.push(record)
      continue
    }
    if (mergeNoticeIntoList(kept, record)) continue
    kept.push(record)
  }
  return kept
}

function mergePrependBoundary(records, rows) {
  const last = lastNoticeOf(records)
  if (last === null) return records
  const first = firstNoticeOf(rows)
  if (first === null || !sameNoticeFocus(last, first)) return records
  replaceRowRecord(rows, first, mergeNoticeRecords(last, first))
  return records.filter((record) => record !== last)
}

export function prependEvents(events) {
  const records = []
  for (const event of events) {
    const record = recordOf(event)
    if (record) records.push(record)
  }
  noteCursors(events)
  if (!records.length) return
  const batch = mergePrependRecords(records)
  const merged = mergePrependBoundary(batch, state.rows)
  if (!merged.length) {
    invalidatePillAnchor()
    scheduleTaskMeasure()
    scheduleStickToBottom()
    return
  }
  const nodes = []
  let prevDay = null
  for (const record of merged) {
    if (record.day !== prevDay) nodes.push(separator(record.date, record.day))
    nodes.push(record.el)
    prevDay = record.day
  }
  const first = state.rows.length ? state.rows[0] : null
  if (first && prevDay !== first.day) nodes.push(separator(first.date, first.day))
  while (firstElementOf(els.rows) && firstElementOf(els.rows).classList.contains("sep")) {
    firstElementOf(els.rows).remove()
  }
  const reference = firstElementOf(els.rows)
  for (const node of nodes) els.rows.insertBefore(node, reference)
  state.rows = merged.concat(state.rows)
  invalidatePillAnchor()
  scheduleTaskMeasure()
  scheduleStickToBottom()
}

export function updateLoadEarlier() {
  const nearTop = nearTimelineTop()
  const busy = state.loadingEarlier === true
  const more = state.loaded && state.oldest !== null && state.oldest > 0 && !state.exhausted
  const done = state.loaded && state.exhausted === true
  const showMore = busy || (more && nearTop)
  const showEnd = done && !busy && nearTop
  els.loadWrap.hidden = !showMore && !showEnd
  els.loadBtn.hidden = showEnd
  if (els.loadEnd) els.loadEnd.hidden = !showEnd
  setBusy(els.loadBtn, state.loadingEarlier)
  els.loadBtn.textContent = state.loadingEarlier ? "加载中…" : "加载更早"
}

function nearTimelineTop() {
  const box = els.timeline
  if (!box) return false
  return box.scrollTop <= NEAR_TOP_PX
}

let loadEarlierFrame = 0

function scheduleLoadEarlier() {
  if (loadEarlierFrame) return
  loadEarlierFrame = window.requestAnimationFrame(() => {
    loadEarlierFrame = 0
    updateLoadEarlier()
  })
}

function watchLoadEarlier() {
  els.timeline.addEventListener("scroll", scheduleLoadEarlier, { passive: true })
}

export function trimTimeline(limit = TIMELINE_WINDOW) {
  const outcome = pruneTimeline(state, limit)
  if (!outcome.removed.length) return outcome
  for (const record of outcome.removed) {
    const node = record && record.el
    if (node && (node.parentNode || node.parentElement)) node.remove()
  }
  while (firstElementOf(els.rows) && firstElementOf(els.rows).classList.contains("sep")) {
    firstElementOf(els.rows).remove()
  }
  const first = state.rows[0]
  if (first && first.date instanceof Date) els.rows.insertBefore(separator(first.date, first.day), firstElementOf(els.rows))
  invalidatePillAnchor()
  updateLoadEarlier()
  return outcome
}

export function revealTimeline() {
  if (!els.timeline) return
  revealTimelineStatus()
}

export const LOCATE_HIGHLIGHT_MS = 1600

let locatedRow = null

let locatedTimer = 0

export function timelineRowOf(seq) {
  const wanted = numberOf(seq)
  if (wanted === null) return null
  const found = state.rows.find((record) => {
    if (record === null || typeof record !== "object") return false
    if (numberOf(record.seq) === wanted) return true
    if (!Array.isArray(record.seqs)) return false
    return record.seqs.some((entry) => numberOf(entry) === wanted)
  })
  const node = found === undefined ? null : found.el
  return node !== null && typeof node === "object" ? node : null
}

function prefersReducedMotion() {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches === true
}

function clearLocated() {
  if (locatedRow !== null && locatedRow.classList && typeof locatedRow.classList.remove === "function") locatedRow.classList.remove("is-located")
  locatedRow = null
}

function markLocated(node) {
  if (locatedTimer) window.clearTimeout(locatedTimer)
  clearLocated()
  locatedRow = node
  if (node.classList && typeof node.classList.add === "function") node.classList.add("is-located")
  locatedTimer = window.setTimeout(() => {
    locatedTimer = 0
    clearLocated()
  }, LOCATE_HIGHLIGHT_MS)
}

async function fetchWindowBefore(seq) {
  try {
    const data = await api(`/events?before=${seq + 1}&tail=${TAIL}&view=conversation`)
    const events = Array.isArray(data && data.events) ? data.events : []
    if (!events.length) return false
    const total = numberOf(data && data.total)
    if (total !== null) state.eventCount = Math.max(state.eventCount, total)
    prependEvents(events)
    return true
  } catch {
    return false
  }
}

export async function jumpToTimelineSeq(seq) {
  const wanted = numberOf(seq)
  if (wanted === null) return false
  const target = Math.trunc(wanted)
  let node = timelineRowOf(target)
  if (node === null) {
    const fetched = await fetchWindowBefore(target)
    node = fetched ? timelineRowOf(target) : null
  }
  if (node === null) {
    toast(`时间线里找不到 seq ${target}`)
    return false
  }
  stopStickToBottom()
  state.pendingNewCount = 0
  if (typeof node.scrollIntoView === "function") node.scrollIntoView({ block: "center", behavior: prefersReducedMotion() ? "auto" : "smooth" })
  markLocated(node)
  return true
}

export { loadTail, loadEarlier }

const nothing = () => {}

export function wireTimeline({ updateHead: h = nothing, showProblem: p = nothing, clearProblem: c = nothing, revealStatus: r = nothing, openFocus: f = nothing }) {
  updateHead = h; showProblem = p; clearProblem = c; revealTimelineStatus = r
  wireNoticeLinks(f)
  watchLoadEarlier()
}

let openFocusRow = nothing

function wireNoticeLinks(open) {
  openFocusRow = open
  els.rows.addEventListener("click", (event) => {
    const target = event.target instanceof Element ? event.target : null
    if (!target) return
    const button = target.closest(".notice-open")
    if (!button) return
    const focusId = String(button.dataset.focusId ?? "")
    if (focusId !== "") openFocusRow(focusId)
  })
}
