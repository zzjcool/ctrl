import { t, onLocaleChange } from "./i18n.js"
import { api, toast } from "./api.js"
import { numberOf, toDate, dayKey, dayLabel, timeLabel } from "./time-format.js"
import { syncedNow } from "./time-sync.js"
import { TAIL } from "./constants.js"
import { state, els } from "./store.js"
import { invalidatePillAnchor, scheduleStickToBottom, scrollToBottom, stopStickToBottom, updateJumpPill } from "./scroll.js"
import { el } from "./web-utils.js"
import { attachmentBytes, rememberAttachmentMeta, rememberAttachmentNames, splitImageMarkers } from "./images.js"
import { appendTextWithJobLinks, callInto, createCardFor, imageThumb, measureJobTasks, resultInto, scheduleTaskMeasure } from "./cards.js"
import { renderProse } from "./prose.js"
import { THINKING_LABEL_SETTLED, claimLiveThinking, rememberSettledThinking, thinkingBlock } from "./thinking.js"
import { pruneUnclaimedThinking, retireClaimedThinking } from "./thinking-retire.js"
import { claimToolStreamCard, upgradeToolStreamCard } from "./tool-stream.js"
import { claimOptimisticUser, clearPartial, consumeFrozenPartial, dropUnclaimedDrafts, partialHold, partialText } from "./composer-queue.js"
import { focusNoticeRow, noticeFields } from "./notice-card.js"
import { noteFocusNotice } from "./unread-notify.js"
import { landingArrivals, proseArrive } from "./arrival.js"
import { TIMELINE_WINDOW, pruneTimeline } from "./timeline-window.js"
import { parseIuiActionMessage, renderIuiActionMessage } from "./iui-action.js"
import { paintQuoteBlock, paintQuoteText, parseQuoteContext, rememberQuotableMessage, resolveQuoteMentions, splitQuoteContext } from "./quote-model.js"
import { attachEventQuote, refreshEventQuote } from "./row-quote.js"
import { orderAnchorBefore, orderClaim, orderDropNode, orderSeq } from "./timeline-order.js"
import { cancelEarlier, scheduleEarlierCheck, wireEarlier } from "./timeline-earlier.js"
import { captureTimelineAnchor, restoreTimelineAnchor } from "./timeline-anchor.js"
import { appendDeferredBatch } from "./timeline-batch.js"
import { replayTimelineLocale, timelineLocaleBusy } from "./timeline-locale.js"
let updateHead = () => {}
let VIEW_IMAGE_NOTE = t("timeline.image-read-by-the-assistant-via-view-image-n")
onLocaleChange(() => { VIEW_IMAGE_NOTE = t("timeline.image-read-by-the-assistant-via-view-image-n") })
let showProblem = () => {}
let clearProblem = () => {}
let revealTimelineStatus = () => {}
let initialAround = null
const eventLog = new Map()
let localeRefreshPending = false
export function setInitialTimelineAround(seq) {
  const n = Number(seq)
  initialAround = seq === null || seq === undefined || !Number.isFinite(n) ? null : Math.max(0, Math.trunc(n))
}
async function loadTail({ scroll = true } = {}) {
  cancelEarlier()
  try {
    const around = typeof initialAround === "number" ? initialAround : null
    if (around !== null) initialAround = null
    const data = await api(around === null ? `/events?tail=${TAIL}&view=conversation` : `/events?around=${around}&tail=${TAIL}&view=conversation`)
    if (data && data.media && typeof data.media === "object" && typeof rememberAttachmentMeta === "function") for (const [path, meta] of Object.entries(data.media)) rememberAttachmentMeta(path, meta); if (data && data.mediaNames && typeof rememberAttachmentNames === "function") rememberAttachmentNames(data.mediaNames)
    const total = numberOf(data && data.total)
    if (total !== null) state.eventCount = Math.max(state.eventCount, total)
    const events = Array.isArray(data && data.events) ? data.events : []
    await appendEvents(events, { history: true })
    clearProblem()
    if (scroll && state.stickToBottom) scrollToBottom()
    return true
  } catch (error) {
    showProblem(error)
    return error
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
  const refs = typeof parseQuoteContext === "function" ? parseQuoteContext(split.quotes) : []
  const tokens = typeof resolveQuoteMentions === "function" ? resolveQuoteMentions(split.text, refs) : []
  if (split.text !== "" || split.quotes === "") {
    const line = el("p", "user-text")
    line.appendChild(el("span", "user-mark", "›"))
    if (typeof paintQuoteText === "function") paintQuoteText(line, split.text, tokens, appendTextWithJobLinks)
    else appendTextWithJobLinks(line, split.text)
    body.appendChild(line)
  }
  if (tokens.length === 0 && split.quotes !== "" && typeof paintQuoteBlock === "function") body.appendChild(paintQuoteBlock(split.quotes))
}
export function paintMessage(body, text, paintText, options) {
  const parsed = splitImageMarkers(text)
  if (parsed.text) paintText(body, parsed.text)
  if (parsed.images.length > 0) {
    const strip = el("div", "user-images")
    const lazy = Boolean(options && (options.historical === true || options.history === true))
    for (const file of parsed.images) strip.appendChild(imageThumb(file, attachmentBytes(file), { lazy }))
    body.appendChild(strip)
  }
  return Boolean(parsed.text) || parsed.images.length > 0
}
function buildUserRow(row, body, data, options) {
  if (data.kind === "job") return false
  const text = String(data.text ?? "")
  if (!text.trim()) return false
  if (data.kind === "view_image") {
    if (!paintViewImage(body, text, options)) return false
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
  return paintMessage(body, text, userLine, options)
}
function paintViewImage(body, text, options) {
  const parsed = splitImageMarkers(text)
  if (parsed.images.length === 0) return false
  const block = el("details", "view-image-block")
  const summary = el("summary", "view-image-summary")
  summary.appendChild(el("span", "view-image-name", "view_image"))
  summary.appendChild(el("span", "view-image-note", VIEW_IMAGE_NOTE))
  block.appendChild(summary)
  const strip = el("div", "view-image-images")
  const lazy = Boolean(options && (options.historical === true || options.history === true))
  for (const file of parsed.images) strip.appendChild(imageThumb(file, attachmentBytes(file), { lazy }))
  block.appendChild(strip)
  body.appendChild(block)
  return true
}
function liveText(node, fallback) {
  return node && node.text && typeof node.text.textContent === "string" ? node.text.textContent : fallback
}
export function buildRow(event, options) {
  const callIds = []
  const date = toDate(event.ts) || new Date(typeof syncedNow === "function" ? syncedNow() : Date.now())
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
  row.append(body)
  switch (type) {
    case "user_message": {
      if (!buildUserRow(row, body, data, options)) return null
      break
    }
    case "assistant_message": {
      const text = String(data.text ?? "")
      const parts = assistantThinkingParts(data, event, options)
      if (parts.claimed && typeof retireClaimedThinking === "function") retireClaimedThinking(parts.claimed)
      if (!text.trim() && parts.thinking === "") return null
      row.classList.add("row-agent")
      paintMessage(body, text, renderProse, options)
      paintAssistantThinking(body, parts, event)
      break
    }
    case "tool_call": {
      const placed = applyToolEvent(type, row, body, data, event.ts, callIds, options)
      if (placed.existing) {
        if (placed.row) refreshEventQuote(placed.row, event, type)
        return null
      }
      if (placed.reused) {
        placed.row.dataset.type = type
        attachEventQuote(placed.row, time, event, type)
        return { seq: event.seq, date, day: dayKey(date), el: placed.row, callIds, reused: true }
      }
      break
    }
    case "tool_result": {
      const placed = applyToolEvent(type, row, body, data, event.ts, callIds, options)
      if (placed.existing) {
        if (placed.row) refreshEventQuote(placed.row, event, type)
        return null
      }
      if (placed.reused) {
        placed.row.dataset.type = type
        attachEventQuote(placed.row, time, event, type)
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
      const line = el("div", "note-line", kept === null ? t("quote.context-compacted") : t("quote.context-compacted-kept-from-seq-0", [kept]))
      body.appendChild(line)
      break
    }
    default:
      return null
  }
  attachEventQuote(row, time, event, type)
  return { seq: event.seq, date, day: dayKey(date), el: row, callIds }
}
function applyToolEvent(type, row, body, data, ts, callIds, options) {
  const callId = String(data.callId ?? "")
  const existing = callId ? state.tools.get(callId) : null
  if (existing) {
    if (type === "tool_call") {
      const upgraded = upgradeToolStreamCard(existing, data, ts)
      if (upgraded) {
        if (callId) callIds.push(callId)
        return { row: upgraded, reused: true }
      }
      callInto(existing, data, ts, options)
      return { existing: true, row: existing.root && existing.root.__quoteRow }
    }
    resultInto(existing, data, ts, options)
    return { existing: true, row: existing.root && existing.root.__quoteRow }
  }
  if (type === "tool_call") {
    const pending = options && (options.historical === true || options.history === true) ? null : claimToolStreamCard(callId, data.name)
    if (pending) {
      if (callId) {
        state.tools.set(callId, pending)
        callIds.push(callId)
      }
      const upgraded = upgradeToolStreamCard(pending, data, ts)
      if (upgraded) {
        pending.root.__quoteRow = upgraded
        return { row: upgraded, reused: true }
      }
    }
    const card = createCardFor(data.name)
    callInto(card, data, ts, options)
    if (callId) {
      state.tools.set(callId, card)
      callIds.push(callId)
    }
    row.classList.add("row-tool")
    body.appendChild(card.root)
    card.root.__quoteRow = row
    return { row, reused: false }
  }
  const card = createCardFor(data.name)
  if (callId) {
    state.tools.set(callId, card)
    callIds.push(callId)
  }
  resultInto(card, data, ts, options)
  row.classList.add("row-tool")
  body.appendChild(card.root)
  card.root.__quoteRow = row
  return { row, reused: false }
}
function assistantThinkingParts(data, event, options) {
  const raw = typeof data.thinking === "string" ? data.thinking : ""
  let thinking = raw.trim() === "" ? "" : raw
  const at = toDate(event.ts)
  const claimed = thinking === "" || (options && (options.historical === true || options.history === true)) ? null : claimLiveThinking(thinking, at === null ? Number.NaN : at.getTime())
  if (thinking !== "" && !claimed) {
    const prev = state.thinkingDedupe && typeof state.thinkingDedupe === "object" ? state.thinkingDedupe : null
    if (prev && typeof prev.text === "string" && (prev.text === thinking || prev.text.startsWith(thinking) || thinking.startsWith(prev.text))) {
      if (thinking.length > prev.text.length && thinking.startsWith(prev.text)) {
        const target = prev.textEl || (prev.node && (prev.node.textEl || prev.node.text))
        if (target) target.textContent = thinking
        prev.text = thinking
      }
      thinking = ""
    }
  }
  return { raw, thinking, claimed, owned: false }
}
function paintAssistantThinking(body, parts, event) {
  if (parts.thinking === "") return
  const block = thinkingBlock(parts.thinking, THINKING_LABEL_SETTLED)
  body.insertBefore(block.block, body.firstElementChild ?? null)
  rememberSettledThinking(block, parts.thinking, event)
  state.thinkingDedupe = { text: parts.thinking, node: null, textEl: block.text }
}
export function recordOf(event, options) {
  if (!event || typeof event !== "object") return null
  const seq = numberOf(event.seq)
  if (seq === null || state.seen.has(seq)) return null
  state.seen.add(seq)
  try {
    let record = event.type === "focus_notice" ? focusNoticeRow(event) : buildRow(event, options)
    if (record === null) return null
    if (event.type === "focus_notice") noteFocusNotice({ ...noticeFields(event.data), seq })
    if (typeof eventLog !== "undefined") eventLog.set(Math.trunc(seq), event)
    record = markRowSeq(record, seq); if (event.type === "user_message" && event.data && typeof event.data.clientMessageId === "string" && event.data.clientMessageId.trim() !== "" && record && record.el && record.el.dataset) record.el.dataset.clientMessageId = event.data.clientMessageId.trim()
    const node = record && record.el
    if (options && options.historical === true && node && node.classList) node.classList.add("is-history")
    if (options && options.history === true && node && node.style) node.style.animation = "none"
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
    rememberQuotableMessage(record.el, { seq, role: "assistant", text })
    return
  }
  if (event.type === "user_message" && !text.startsWith("[ctrl]")) {
    rememberQuotableMessage(record.el, { seq, role: "user", text })
  }
}
function markRowSeq(record, seq) {
  const node = record === null ? null : record.el
  if (node !== null && node !== undefined && node.dataset) node.dataset.seq = String(Math.trunc(seq))
  if (node !== null && node !== undefined) {
    if (typeof record.day === "string") node.__timelineDay = record.day
    node.__timelineDate = record.date
  }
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
  const ordered = Array.from(events || [])
  ordered.sort((left, right) => {
    const a = left && left.seq !== null && left.seq !== undefined && left.seq !== "" ? Number(left.seq) : NaN
    const b = right && right.seq !== null && right.seq !== undefined && right.seq !== "" ? Number(right.seq) : NaN
    if (!Number.isFinite(a) && !Number.isFinite(b)) return 0
    if (!Number.isFinite(a)) return 1
    if (!Number.isFinite(b)) return -1
    return a - b
  })
  const anchor = state.stickToBottom || typeof captureTimelineAnchor !== "function" ? null : captureTimelineAnchor(els.timeline, els.rows)
    if (options && options.history === true && options.defer !== false && ordered.length > 40 && typeof window !== "undefined") {
    noteCursors(ordered)
    return appendDeferredBatch(ordered, options, anchor, { recordOf, timelineSeqOf, placeTimelineRow, insertTimelineRow, lastTimelineDay, reconcileLive })
  }
  const records = []
  const frozenTexts = []
  const settledTexts = []
  for (const event of ordered) {
    const record = recordOf(event, options)
    if (!record) continue
    if (claimOptimisticUser(event, record)) continue
    records.push(record)
    const text = event && event.type === "assistant_message" && event.data && typeof event.data.text === "string" && event.data.text !== "" ? event.data.text : null
    frozenTexts.push(text)
    if (text !== null) settledTexts.push(text)
  }
  noteCursors(ordered)
  if (!records.length) return
  const streamed = Boolean(state.partialEl)
  if (streamed || (typeof partialHold !== "undefined" && partialHold && typeof partialHold.text === "function" && partialHold.text() !== "") || (Array.isArray(state.frozenPartials) && state.frozenPartials.length > 0)) for (const record of records) { const node = record && record.el; if (node && node.classList && (node.classList.contains("row-agent") || node.classList.contains("row-tool")) && node.style) node.style.animation = "none" }
  const settled = records.some((record) => record.el && record.el.dataset && record.el.dataset.type === "assistant_message")
  if (settled) {
    const activeText = state.partialEl && typeof partialText === "function" ? partialText() : ""
    const matchesActive = activeText !== "" && settledTexts.some((text) => text === activeText)
    if (matchesActive || partialHold.text() !== "" || !(state.turn && state.turn.running)) clearPartial(true)
  }
  const kept = records
  let prevDay = lastTimelineDay()
  for (let index = 0; index < kept.length; index += 1) {
    if (frozenTexts[index] !== null && typeof consumeFrozenPartial === "function") consumeFrozenPartial(frozenTexts[index])
    const record = kept[index]
    const seq = timelineSeqOf(record)
    if (seq !== null) {
      if (record.reused === true) orderClaim(state, record.el, seq)
      else orderSeq(state, record.el, seq)
      prevDay = placeTimelineRow(record, prevDay)
      insertTimelineRow(record)
      continue
    }
    if (record.reused !== true) prevDay = placeTimelineRow(record, prevDay)
    insertTimelineRow(record)
  }
  if (anchor && typeof restoreTimelineAnchor === "function" && restoreTimelineAnchor(anchor, els.timeline)) state.lastTimelineScrollTop = els.timeline.scrollTop
  if (options && options.arrive === true) proseArrive(landingArrivals(kept, streamed))
  invalidatePillAnchor()
  if (!state.stickToBottom) {
    if (!(options && options.localeReplay === true)) state.pendingNewCount += kept.length
    updateJumpPill()
  }
  if (typeof window !== "undefined" && window && typeof window.__ctrlReadingClampUnread === "function") window.__ctrlReadingClampUnread()
  scheduleTaskMeasure()
  scheduleStickToBottom()
  if (state.turn && state.turn.running === false && records.some((record) => record.el && record.el.dataset && record.el.dataset.type === "assistant_message")) {
    reconcileLive()
    if (typeof dropUnclaimedDrafts === "function") {
      const dropped = dropUnclaimedDrafts()
      if (dropped.length > 0) {
        invalidatePillAnchor()
        scheduleTaskMeasure()
        scheduleStickToBottom()
      }
    }
  }
}
function reconcileLive() {
  if (!state || !state.turn || state.turn.running === true) return 0
  let removed = 0
  if (typeof pruneUnclaimedThinking === "function") removed += pruneUnclaimedThinking().length
  if (removed > 0) {
    invalidatePillAnchor()
    scheduleTaskMeasure()
    scheduleStickToBottom()
  }
  return removed
}
function timelineRowsOf(parent) {
  const children = parent && parent.children
  if (!children || typeof children.length !== "number") return []
  const rows = []
  for (let index = 0; index < children.length; index += 1) {
    const child = typeof children.item === "function" ? children.item(index) : children[index]
    if (child) rows.push(child)
  }
  return rows
}
function timelineIsSep(node) {
  return Boolean(node && node.classList && typeof node.classList.contains === "function" && node.classList.contains("sep"))
}
function timelineRowKey(node) {
  if (!node || !node.classList) return -Infinity
  if (typeof node.classList.contains === "function" && node.classList.contains("row-optimistic")) return -Infinity
  if (typeof node.__timelineSeq === "number" && Number.isFinite(node.__timelineSeq)) return node.__timelineSeq
  if (node.dataset && node.dataset.seq !== undefined && node.dataset.seq !== "") {
    const seq = Number(node.dataset.seq)
    if (Number.isFinite(seq)) return seq
  }
  return Infinity
}
function timelineSeqOf(record) {
  if (!record || record.seq === null || record.seq === undefined || record.seq === "") return null
  const seq = Number(record.seq)
  return Number.isFinite(seq) ? seq : null
}
function timelineStreamAnchor() {
  const streamRows = Array.isArray(state.toolStreamRows) ? state.toolStreamRows : []
  for (const row of streamRows) {
    if (!row) continue
    if (row.parentNode === els.rows || row.parentElement === els.rows) return row
    const siblings = els.rows.children
    if (siblings && typeof siblings.indexOf === "function" && siblings.indexOf(row) >= 0) return row
  }
  return null
}
function timelineAppendNode(node) {
  if (!node || !els.rows) return
  if (typeof els.rows.appendChild === "function") els.rows.appendChild(node)
  else if (typeof els.rows.insertBefore === "function") els.rows.insertBefore(node, null)
}
function lastTimelineDay() {
  const rows = timelineRowsOf(els.rows)
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const row = rows[index]
    if (timelineIsSep(row)) continue
    if (typeof row.__timelineDay === "string") return row.__timelineDay
  }
  const last = state.rows.length ? state.rows[state.rows.length - 1] : null
  return last && typeof last.day === "string" ? last.day : null
}
function rebuildTimelineSeparators() {
  const host = els.rows
  if (!host || typeof host.insertBefore !== "function") return
  for (const node of timelineRowsOf(host)) {
    if (timelineIsSep(node) && typeof node.remove === "function") node.remove()
  }
  let prev = null
  for (const node of timelineRowsOf(host)) {
    if (timelineIsSep(node)) continue
    const day = typeof node.__timelineDay === "string" ? node.__timelineDay : null
    if (day === null) continue
    if (day !== prev) host.insertBefore(separator(node.__timelineDate || new Date(typeof syncedNow === "function" ? syncedNow() : Date.now()), day), node)
    prev = day
  }
}
function placeTimelineRow(record, prevDay) {
  const node = record && record.el
  if (!node) return prevDay
  if (typeof record.day === "string") node.__timelineDay = record.day
  node.__timelineDate = record.date
  const seq = timelineSeqOf(record)
  let anchor = null
  if (seq !== null) {
    anchor = typeof orderAnchorBefore === "function" ? orderAnchorBefore(state, els.rows, [seq, 0]) : null
    if (anchor === null && typeof orderAnchorBefore !== "function") {
      for (const row of timelineRowsOf(els.rows)) {
        if (timelineIsSep(row)) continue
        if (timelineRowKey(row) > seq) {
          anchor = row
          break
        }
      }
    }
  } else {
    anchor = timelineStreamAnchor()
  }
  const parent = node.parentNode || node.parentElement || null
  if (anchor) {
    const rows = timelineRowsOf(els.rows)
    const at = rows.indexOf(node)
    const nextRow = at >= 0 ? rows[at + 1] || null : null
    if (parent !== els.rows || nextRow !== anchor) {
      if (parent === els.rows && typeof node.remove === "function" && at < 0) node.remove()
      if (typeof els.rows.insertBefore === "function") els.rows.insertBefore(node, anchor)
      else timelineAppendNode(node)
    }
    rebuildTimelineSeparators()
    return lastTimelineDay()
  }
  const rows = timelineRowsOf(els.rows)
  let lastRow = null
  for (const row of rows) if (!timelineIsSep(row)) lastRow = row
  const alreadyLast = lastRow === node
  if (record.day !== prevDay && !alreadyLast) timelineAppendNode(separator(record.date, record.day))
  if (!alreadyLast) {
    if (parent === els.rows && typeof node.remove === "function") node.remove()
    timelineAppendNode(node)
  }
  return record.day
}

function insertTimelineRow(record) {
  const seq = timelineSeqOf(record)
  if (seq === null) {
    state.rows.push(record)
    return
  }
  let at = -1
  for (let index = 0; index < state.rows.length; index += 1) {
    const other = timelineSeqOf(state.rows[index])
    if (other !== null && other > seq) {
      at = index
      break
    }
  }
  if (at < 0) state.rows.push(record)
  else state.rows.splice(at, 0, record)
}

function firstElementOf(parent) {
  if (!parent) return null
  if (parent.firstElementChild) return parent.firstElementChild
  const children = parent.children
  if (children && typeof children.length === "number" && children.length > 0) return children[0] || null
  return null
}

export function prependEvents(events, options) {
  const records = []
  for (const event of events) {
    const record = recordOf(event, { historical: true })
    if (!record) continue
    if (record.reused === true || (record.el && record.el.parentNode === els.rows)) continue
    const seq = timelineSeqOf(record)
    if (seq !== null) orderSeq(state, record.el, seq)
    records.push(record)
  }
  noteCursors(events)
  if (!records.length) return 0
  records.sort((left, right) => (timelineSeqOf(left) ?? 0) - (timelineSeqOf(right) ?? 0))
  const children = timelineRowsOf(els.rows)
  const leading = children.length > 0 ? children[0] : null
  const first = state.rows.length ? state.rows[0] : null
  const reuseSep = Boolean(first && timelineIsSep(leading) && records[records.length - 1].day === first.day)
  const before = []
  const after = []
  let prevDay = null
  for (const record of records) {
    if (reuseSep && record.day === first.day) {
      after.push(record.el)
      continue
    }
    if (record.day !== prevDay) before.push(separator(record.date, record.day))
    before.push(record.el)
    prevDay = record.day
  }
  if (first && prevDay !== first.day && !reuseSep && !timelineIsSep(leading)) {
    before.push(separator(first.date, first.day))
  }
  const sepIndex = reuseSep ? children.indexOf(leading) : -1
  const firstRow = reuseSep ? (sepIndex >= 0 ? children[sepIndex + 1] ?? null : null) : leading
  for (const node of before) els.rows.insertBefore(node, reuseSep ? leading : firstRow)
  for (const node of after) els.rows.insertBefore(node, firstRow)
  state.rows = records.concat(state.rows)
  measureJobTasks()
  invalidatePillAnchor()
  scheduleTaskMeasure()
  if (!options || options.preserveScroll !== true) scheduleStickToBottom()
  return records.length
}

export function trimTimeline(limit = TIMELINE_WINDOW) {
  if (state.stickToBottom === false || state.loadingEarlier === true) return { removed: [], droppedTools: 0, droppedSeen: 0 }
  const outcome = pruneTimeline(state, limit)
  if (!outcome.removed.length) return outcome
  for (const record of outcome.removed) {
    const node = record && record.el
    const seq = timelineSeqOf(record)
    if (seq !== null) eventLog.delete(Math.trunc(seq))
    if (node) orderDropNode(state, node)
    if (node && (node.parentNode || node.parentElement)) node.remove()
  }
  while (firstElementOf(els.rows) && firstElementOf(els.rows).classList.contains("sep")) {
    firstElementOf(els.rows).remove()
  }
  const first = state.rows[0]
  if (first && first.date instanceof Date) els.rows.insertBefore(separator(first.date, first.day), firstElementOf(els.rows))
  invalidatePillAnchor()
  scheduleEarlierCheck()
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
    if (data && data.media && typeof data.media === "object" && typeof rememberAttachmentMeta === "function") for (const [path, meta] of Object.entries(data.media)) rememberAttachmentMeta(path, meta); if (data && data.mediaNames && typeof rememberAttachmentNames === "function") rememberAttachmentNames(data.mediaNames)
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
  cancelEarlier()
  const target = Math.trunc(wanted)
  let node = timelineRowOf(target)
  if (node === null) {
    const fetched = await fetchWindowBefore(target)
    node = fetched ? timelineRowOf(target) : null
  }
  if (node === null) {
    toast(t("timeline.target-message-not-found-in-timeline"))
    return false
  }
  stopStickToBottom()
  state.pendingNewCount = 0
  if (typeof node.scrollIntoView === "function") node.scrollIntoView({ block: "center", behavior: prefersReducedMotion() ? "auto" : "smooth" })
  markLocated(node)
  return true
}

export function refreshTimelineLocale() {
  if (typeof document === "undefined" || !els.rows) return false
  if (timelineLocaleBusy(state, partialText, partialHold)) { localeRefreshPending = true; return false }
  localeRefreshPending = false
  const events = [...eventLog.values()].filter((event) => event && Number.isFinite(Number(event.seq))).sort((left, right) => Number(left.seq) - Number(right.seq))
  if (events.length === 0) return false
  return replayTimelineLocale({ state, els, events, rowsOf: timelineRowsOf, rowOf: timelineRowOf, scrollBottom, clearPartial, appendEvents, invalidate: invalidatePillAnchor, measure: scheduleTaskMeasure })
}

export function flushTimelineLocale() {
  if (!localeRefreshPending) return false
  return refreshTimelineLocale()
}

export { loadTail }

const nothing = () => {}

export function wireTimeline({ updateHead: h = nothing, showProblem: p = nothing, clearProblem: c = nothing, revealStatus: r = nothing, openFocus: f = nothing }) {
  updateHead = h; showProblem = p; clearProblem = c; revealTimelineStatus = r
  wireNoticeLinks(f)
  wireMentionLinks()
  wireEarlier({ prependEvents, updateHead: () => updateHead() })
}

let openFocusRow = nothing

let mentionLinksWired = false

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

function wireMentionLinks() {
  if (mentionLinksWired) return
  if (typeof document === "undefined" || typeof document.addEventListener !== "function") return
  mentionLinksWired = true
  document.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" && event.key !== " ") return
    const target = event.target instanceof Element ? event.target : null
    const link = target ? target.closest(".mention-link") : null
    if (!link) return
    if (typeof event.preventDefault === "function") event.preventDefault()
    if (typeof event.stopPropagation === "function") event.stopPropagation()
    if (typeof link.click === "function") link.click()
  })
  document.addEventListener("click", (event) => {
    const target = event.target instanceof Element ? event.target : null
    if (!target) return
    const link = target.closest(".mention-link")
    if (!link) return
    const selection = typeof window !== "undefined" && typeof window.getSelection === "function" ? String(window.getSelection() || "") : ""
    if (selection !== "" && event.detail !== 0) return
    if (typeof event.preventDefault === "function") event.preventDefault()
    if (typeof event.stopPropagation === "function") event.stopPropagation()
    const kind = String(link.dataset.mentionKind ?? "")
    if (kind === "focus") {
      const focusId = String(link.dataset.focusId ?? "").trim()
      if (focusId === "") {
        toast(t("timeline.couldn-t-find-this-focus"))
        return
      }
      openFocusRow(focusId)
      return
    }
    if (kind === "message") {
      const rawSeq = Number(link.dataset.messageSeq)
      const seq = Number.isFinite(rawSeq) ? Math.trunc(rawSeq) : null
      if (seq === null) {
        toast(t("timeline.couldn-t-find-the-quoted-message"))
        return
      }
      void jumpToTimelineSeq(seq)
    }
  })
}
