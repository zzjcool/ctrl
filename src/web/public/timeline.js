import { api, toast, messageOf } from "./api.js"
import { numberOf, toDate, dayKey, dayLabel, timeLabel } from "./time-format.js"
import { NEAR_TOP_PX, TAIL } from "./constants.js"
import { state, els } from "./store.js"
import { invalidatePillAnchor, scheduleStickToBottom, scrollToBottom, stopStickToBottom, updateJumpPill } from "./scroll.js"
import { el, setBusy } from "./web-utils.js"
import { attachmentBytes, splitImageMarkers } from "./images.js"
import { appendTextWithJobLinks, callInto, createCardFor, imageThumb, resultInto, scheduleTaskMeasure } from "./cards.js"
import { renderProse } from "./prose.js"
import { THINKING_LABEL_SETTLED, claimLiveThinking, thinkingBlock, updateLiveThinkingText } from "./thinking.js"
import { claimToolStreamCard, clearSettledToolStreams, upgradeToolStreamCard } from "./tool-stream.js"
import { claimOptimisticUser, clearPartial, partialHold } from "./composer-queue.js"
import { focusNoticeRow, noticeFields } from "./notice-card.js"
import { noteFocusNotice } from "./unread-notify.js"
import { landingArrivals, proseArrive } from "./arrival.js"
import { TIMELINE_WINDOW, pruneTimeline } from "./timeline-window.js"
import { skeletonBox } from "./skeleton.js"
import { parseIuiActionMessage, renderIuiActionMessage } from "./iui-action.js"
import { paintQuoteBlock, rememberQuotableMessage, splitQuoteContext } from "./quote-model.js"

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
    showProblem(`会话加载失败：${messageOf(error)}`)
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
    toast(`加载更早的消息失败：${messageOf(error)}`)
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
  if (typeof prose === "string" && typeof parseIuiActionMessage === "function") {
    const action = parseIuiActionMessage(prose)
    if (action !== null) {
      const doc = body.ownerDocument ?? (typeof document === "undefined" ? null : document)
      const card = renderIuiActionMessage(action, doc)
      if (card !== null) {
        body.appendChild(card)
        return
      }
    }
  }
  const split = typeof splitQuoteContext === "function" ? splitQuoteContext(prose) : { text: prose, quotes: "" }
  if (split.text !== "" || split.quotes === "") {
    const line = el("p", "user-text")
    line.appendChild(el("span", "user-mark", "›"))
    appendTextWithJobLinks(line, split.text)
    body.appendChild(line)
  }
  if (split.quotes !== "" && typeof paintQuoteBlock === "function") body.appendChild(paintQuoteBlock(split.quotes))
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

function liveText(node, fallback) {
  return node && node.text && typeof node.text.textContent === "string" ? node.text.textContent : fallback
}

export function buildRow(event) {
  const callIds = []
  const date = toDate(event.ts) || new Date()
  const type = String(event.type || "")
  const data = event.data && typeof event.data === "object" ? event.data : {}
  if (type !== "assistant_message") state.thinkingDedupe = null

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
      const parts = assistantThinkingParts(data, event)
      if (!text.trim() && (parts.thinking === "" || parts.owned)) {
        if (parts.owned) rememberClaimedThinking(parts)
        return null
      }
      row.classList.add("row-agent")
      paintMessage(body, text, renderProse)
      paintAssistantThinking(body, parts)
      break
    }
    case "tool_call": {
      const placed = applyToolEvent(type, row, body, data, event.ts, callIds)
      if (placed.existing) return null
      if (placed.reused) {
        placed.row.dataset.type = type
        placed.row.appendChild(time)
        return { seq: event.seq, date, day: dayKey(date), el: placed.row, callIds, reused: true }
      }
      break
    }
    case "tool_result": {
      const placed = applyToolEvent(type, row, body, data, event.ts, callIds)
      if (placed.existing) return null
      if (placed.reused) {
        placed.row.dataset.type = type
        placed.row.appendChild(time)
        return { seq: event.seq, date, day: dayKey(date), el: placed.row, callIds, reused: true }
      }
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
      body.appendChild(line)
      break
    }
    default:
      return null
  }

  return { seq: event.seq, date, day: dayKey(date), el: row, callIds }
}

function applyToolEvent(type, row, body, data, ts, callIds) {
  const callId = String(data.callId ?? "")
  const existing = callId ? state.tools.get(callId) : null
  if (existing) {
    if (type === "tool_call") {
      const upgraded = upgradeToolStreamCard(existing, data, ts)
      if (upgraded) {
        if (callId) callIds.push(callId)
        return { row: upgraded, reused: true }
      }
      callInto(existing, data, ts)
      return { existing: true }
    }
    resultInto(existing, data, ts)
    return { existing: true }
  }
  if (type === "tool_call") {
    const pending = claimToolStreamCard(callId, data.name)
    if (pending) {
      if (callId) {
        state.tools.set(callId, pending)
        callIds.push(callId)
      }
      const upgraded = upgradeToolStreamCard(pending, data, ts)
      if (upgraded) return { row: upgraded, reused: true }
    }
    const card = createCardFor(data.name)
    callInto(card, data, ts)
    if (callId) {
      state.tools.set(callId, card)
      callIds.push(callId)
    }
    row.classList.add("row-tool")
    body.appendChild(card.root)
    return { row, reused: false }
  }
  const card = createCardFor(data.name)
  if (callId) {
    state.tools.set(callId, card)
    callIds.push(callId)
  }
  resultInto(card, data, ts)
  row.classList.add("row-tool")
  body.appendChild(card.root)
  return { row, reused: false }
}

function assistantThinkingParts(data, event) {
  const raw = typeof data.thinking === "string" ? data.thinking : ""
  let thinking = raw.trim() === "" ? "" : raw
  const at = toDate(event.ts)
  const claimed = thinking === "" ? null : claimLiveThinking(thinking, at === null ? Number.NaN : at.getTime())
  const owned = claimed !== null
  if (thinking !== "" && !owned) {
    const prev = state.thinkingDedupe && typeof state.thinkingDedupe === "object" ? state.thinkingDedupe : null
    if (
      prev &&
      typeof prev.text === "string" &&
      (prev.text === thinking || prev.text.startsWith(thinking) || thinking.startsWith(prev.text))
    ) {
      if (thinking.length > prev.text.length && thinking.startsWith(prev.text)) {
        if (prev.node) updateLiveThinkingText(prev.node, thinking)
        else if (prev.textEl) prev.textEl.textContent = thinking
        prev.text = thinking
      }
      thinking = ""
    }
  }
  return { raw, thinking, claimed, owned }
}

function rememberClaimedThinking(parts) {
  state.thinkingDedupe = { text: liveText(parts.claimed, parts.raw), node: parts.claimed, textEl: null }
}

function paintAssistantThinking(body, parts) {
  if (parts.owned) {
    rememberClaimedThinking(parts)
    return
  }
  if (parts.thinking === "") return
  const block = thinkingBlock(parts.thinking, THINKING_LABEL_SETTLED)
  body.insertBefore(block.block, body.firstElementChild ?? null)
  state.thinkingDedupe = { text: parts.thinking, node: null, textEl: block.text }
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
    const record = markRowSeq(buildRow(event), seq)
    noteQuotableEvent(record, event, seq)
    return record
  } catch {
    return null
  }
}

function noteQuotableEvent(record, event, seq) {
  if (typeof rememberQuotableMessage !== "function") return
  if (!record || !record.el || !event) return
  const text = String(event.data && event.data.text !== undefined ? event.data.text : "")
  if (event.type === "assistant_message") {
    record.el.tabIndex = 0
    rememberQuotableMessage(record.el, { seq, role: "assistant", text })
    return
  }
  if (event.type === "user_message" && !text.startsWith("[ctrl]")) {
    record.el.tabIndex = 0
    rememberQuotableMessage(record.el, { seq, role: "user", text })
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
  const kept = records
  let prevDay = state.rows.length ? state.rows[state.rows.length - 1].day : null
  const mount = (node) => {
    const streamRows = Array.isArray(state.toolStreamRows) ? state.toolStreamRows : []
    const siblings = els.rows.children
    let anchor = null
    for (const row of streamRows) {
      if (!row) continue
      if (row.parentNode === els.rows || row.parentElement === els.rows) {
        anchor = row
        break
      }
      if (siblings && typeof siblings.indexOf === "function" && siblings.indexOf(row) >= 0) {
        anchor = row
        break
      }
    }
    if (anchor && typeof els.rows.insertBefore === "function") els.rows.insertBefore(node, anchor)
    else els.rows.appendChild(node)
  }
  for (const record of kept) {
    if (record.day !== prevDay) mount(separator(record.date, record.day))
    if (record.reused !== true) mount(record.el)
    prevDay = record.day
  }
  for (const record of kept) state.rows.push(record)
  if (typeof clearSettledToolStreams === "function") clearSettledToolStreams()
  if (options && options.arrive === true) proseArrive(landingArrivals(kept, streamed))
  invalidatePillAnchor()
  if (!state.stickToBottom) {
    state.pendingNewCount += kept.length
    updateJumpPill()
  }
  scheduleTaskMeasure()
  scheduleStickToBottom()
}

function firstElementOf(parent) {
  if (!parent) return null
  if (parent.firstElementChild) return parent.firstElementChild
  const children = parent.children
  if (children && typeof children.length === "number" && children.length > 0) return children[0] || null
  return null
}

export function prependEvents(events) {
  const records = []
  for (const event of events) {
    const record = recordOf(event)
    if (record) records.push(record)
  }
  noteCursors(events)
  if (!records.length) return
  const merged = records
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
    toast("时间线中未找到目标消息")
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
