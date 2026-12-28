import { t } from "./i18n.js"
import { api, messageOf, toast } from "./api.js"
import { scheduleTaskMeasure } from "./cards.js"
import { absorbMarkers } from "./composer-attach.js"
import { syncQuoteComposerFromValue } from "./quote-composer.js"
import { rememberQuotableMessage } from "./quote-model.js"
import { OPTIMISTIC_USER_TTL_MS } from "./constants.js"
import { iconMarkup } from "./icons.js"
import { timeLabel, toDate } from "./time-format.js"
import { syncedNow } from "./time-sync.js"
import { placeQuoteClock } from "./row-quote.js"
import { createPartialHold } from "./partial-hold.js"
import { revealReset, revealPush, revealShowAll, revealText } from "./reveal.js"
import { invalidatePillAnchor, scheduleStickToBottom, updateJumpPill } from "./scroll.js"
import { streamingText } from "./thinking.js"
import { orderDropNode, orderLiveNext, orderPending, orderPlaceRow, orderSeq } from "./timeline-order.js"
import { el } from "./web-utils.js"

let state
let els
let buildRow
let separator
let updateComposer
let autosize
let stopWork

export function wireComposerQueue(deps) {
  state = deps.state
  els = deps.els
  buildRow = deps.buildRow
  separator = deps.separator
  updateComposer = deps.updateComposer
  autosize = deps.autosize
  stopWork = deps.stopWork
}

const INBOX_PATH = "/inbox"

let inboxBusy = false

let inboxAgain = false

function inboxItems() {
  const inbox = state.inbox
  return inbox && Array.isArray(inbox.items) ? inbox.items : []
}

function inboxItemView(entry) {
  if (!entry || typeof entry !== "object") return null
  const seq = Number(entry.seq)
  if (!Number.isFinite(seq)) return null
  const text = typeof entry.text === "string" ? entry.text : ""
  if (text === "") return null
  return { seq: Math.trunc(seq), ts: typeof entry.ts === "string" ? entry.ts : "", text }
}

function applyInbox(data) {
  if (!data || typeof data !== "object") return false
  const listed = Array.isArray(data.items) ? data.items : []
  const consumedSeq = Number.isFinite(Number(data.consumedSeq)) ? Math.trunc(Number(data.consumedSeq)) : 0
  const currentConsumed = state.inbox && Number.isFinite(Number(state.inbox.consumedSeq)) ? Math.trunc(Number(state.inbox.consumedSeq)) : -1
  if (consumedSeq < currentConsumed) return false
  const items = []
  for (const entry of listed) {
    const view = inboxItemView(entry)
    if (view !== null && view.seq > consumedSeq) items.push(view)
  }
  const pending = Number(data.pending)
  state.inbox = {
    items,
    pending: Number.isFinite(pending) ? Math.max(0, Math.trunc(pending)) : items.length,
    limit: Number.isFinite(Number(data.limit)) ? Math.max(0, Math.trunc(Number(data.limit))) : 0,
    consumedSeq,
  }
  return true
}

async function refreshInbox() {
  if (inboxBusy) {
    inboxAgain = true
    return false
  }
  inboxBusy = true
  try {
    let applied = false
    for (;;) {
      inboxAgain = false
      const epoch = state.inboxEpoch
      const data = await api(INBOX_PATH)
      if (epoch !== state.inboxEpoch) {
        inboxAgain = true
        continue
      }
      if (applyInbox(data)) applied = true
      renderQueue()
      updateComposer()
      if (!inboxAgain) break
    }
    return applied
  } catch {
    return false
  } finally {
    inboxBusy = false
    inboxAgain = false
  }
}

function queueRow(item) {
  const row = el("div", "queue-item")
  row.dataset.seq = String(item.seq)
  row.appendChild(el("span", "queue-item-text", item.text))
  const drop = el("button", "queue-item-drop")
  drop.type = "button"
  drop.title = t("composer.remove-from-queue")
  drop.setAttribute("aria-label", t("composer.remove-from-queue-0", [item.text]))
  drop.innerHTML = iconMarkup("x")
  drop.addEventListener("click", () => {
    void cancelInboxItem(item.seq)
  })
  row.appendChild(drop)
  return row
}

let queueRenderSignature = ""

function queueFocusKey() {
  const active = typeof document === "undefined" ? null : document.activeElement
  if (!active || !els.queueText || typeof active.closest !== "function") return null
  const drop = active.closest(".queue-item-drop")
  if (!drop) return null
  let node = drop
  while (node && node !== els.queueText) node = node.parentElement
  if (node !== els.queueText) return null
  const row = drop.closest(".queue-item")
  return row && row.dataset ? String(row.dataset.seq ?? "") : null
}

function queueFocusRestore(seq) {
  if (seq === null || seq === "") return
  for (const row of els.queueText.querySelectorAll(".queue-item")) {
    if (String(row.dataset.seq ?? "") !== seq) continue
    const drop = row.querySelector(".queue-item-drop")
    if (drop) drop.focus()
    return
  }
}

function renderQueue() {
  const items = inboxItems()
  if (els.queueBar) els.queueBar.hidden = items.length === 0
  if (els.queueCount) els.queueCount.textContent = items.length ? t("composer.0-queued", [items.length]) : ""
  const signature = items.map((item) => `${item.seq}\u0000${item.text}`).join("\u0001")
  if (!els.queueText || signature === queueRenderSignature) return
  const focusSeq = queueFocusKey()
  queueRenderSignature = signature
  els.queueText.replaceChildren(...items.map(queueRow))
  queueFocusRestore(focusSeq)
}

async function cancelInboxItem(seq) {
  try {
    await api(`${INBOX_PATH}/${seq}`, { method: "DELETE" })
  } catch (error) {
    toast(t("composer.failed-to-cancel-0", [messageOf(error)]))
    void refreshInbox()
    return false
  }
  state.inboxEpoch = (Number.isFinite(Number(state.inboxEpoch)) ? Number(state.inboxEpoch) : 0) + 1
  state.inbox = {
    ...(state.inbox && typeof state.inbox === "object" ? state.inbox : { limit: 0, consumedSeq: 0 }),
    items: inboxItems().filter((item) => item.seq !== seq),
  }
  state.inbox.pending = inboxItems().length
  renderQueue()
  updateComposer()
  return true
}

async function restoreQueued() {
  const items = inboxItems()
  if (items.length === 0) return false
  const text = items.map((item) => item.text).join("\n")
  const draft = els.input.value
  els.input.value = absorbMarkers(draft === "" ? text : `${draft}\n${text}`)
  if (typeof syncQuoteComposerFromValue === "function") syncQuoteComposerFromValue()
  autosize()
  els.input.focus()
  updateComposer()
  for (const item of items) await cancelInboxItem(item.seq)
  return true
}

function stopFromComposer() {
  void restoreQueued().then(() => stopWork())
}

function optimisticUserRows() {
  if (!Array.isArray(state.optimisticRows)) state.optimisticRows = []
  return state.optimisticRows
}

function optimisticText(text) {
  return String(text ?? "").trim()
}

function insertOptimisticUser(text, clientMessageId) {
  const body = optimisticText(text)
  if (!body || body.startsWith("[ctrl]")) return null
  const messageId = typeof clientMessageId === "string" ? clientMessageId.trim() : ""
  const record = buildRow({ type: "user_message", data: { text: body }, ts: new Date().toISOString() })
  if (!record || !record.el) return null
  if (typeof record.day === "string") record.el.__timelineDay = record.day
  record.el.__timelineDate = record.date
  record.el.classList.add("row-optimistic")
  if (record.el.dataset) record.el.dataset.localSend = "true"
  let base = Number.isFinite(Number(state.since)) ? Math.trunc(Number(state.since)) - 1 : 0
  for (const row of state.rows) {
    if (!row || row.seq === null || row.seq === undefined || row.seq === "") continue
    const seq = Number(row.seq)
    if (Number.isFinite(seq)) base = Math.max(base, Math.trunc(seq))
  }
  if (!Number.isFinite(base) || base < 0) base = 0
  const prev = state.rows.length ? state.rows[state.rows.length - 1] : null
  const sep = prev && prev.day === record.day ? null : separator(record.date, record.day)
  if (sep) els.rows.appendChild(sep)
  els.rows.appendChild(record.el)
  state.rows.push(record)
  orderPending(state, record.el, base)
  orderPlaceRow(state, els.rows, record.el)
  if (sep && sep.parentNode === els.rows && sep.nextElementSibling !== record.el) {
    sep.remove()
    els.rows.insertBefore(sep, record.el)
  }
  const entry = { text: body, ...(messageId === "" ? {} : { clientMessageId: messageId }), record, sep, timer: 0, unconfirmed: false }
  optimisticUserRows().push(entry)
  entry.timer = window.setTimeout(() => markUnconfirmedUser(entry), OPTIMISTIC_USER_TTL_MS)
  invalidatePillAnchor()
  updateJumpPill()
  scheduleTaskMeasure()
  scheduleStickToBottom()
  return entry
}

function markUnconfirmedUser(entry) {
  if (!entry || entry.unconfirmed === true) return false
  if (optimisticUserRows().indexOf(entry) < 0) return false
  entry.unconfirmed = true
  entry.timer = 0
  const node = entry.record.el
  node.dataset.unconfirmed = "true"
  node.title = t("composer.unconfirmed-this-message-has-not-been-acknow")
  invalidatePillAnchor()
  scheduleTaskMeasure()
  return true
}

function dropOptimisticUser(entry) {
  if (!entry) return false
  const queue = optimisticUserRows()
  const at = queue.indexOf(entry)
  if (at < 0) return false
  queue.splice(at, 1)
  if (entry.timer) window.clearTimeout(entry.timer)
  const rowAt = state.rows.indexOf(entry.record)
  if (rowAt >= 0) state.rows.splice(rowAt, 1)
  orderDropNode(state, entry.record.el)
  if (entry.record.el.parentNode === els.rows) entry.record.el.remove()
  const sep = entry.sep
  if (sep && sep.parentNode === els.rows && !sep.nextElementSibling) sep.remove()
  invalidatePillAnchor()
  updateJumpPill()
  scheduleTaskMeasure()
  scheduleStickToBottom()
  return true
}

function claimOptimisticUser(event, record) {
  const queue = Array.isArray(state.optimisticRows) ? state.optimisticRows : []
  if (!queue.length) return false
  const node = record && record.el
  if (!node || !node.classList || !node.classList.contains("row-user")) return false
  const data = event.data && typeof event.data === "object" ? event.data : {}
  const text = optimisticText(data.text)
  const rawId = typeof data.clientMessageId === "string" ? data.clientMessageId.trim() : ""
  const matches = (entry) => {
    if (!entry) return false
    if (rawId !== "" && entry.clientMessageId === rawId) return true
    if (rawId !== "" && entry.clientMessageId !== undefined) return false
    return optimisticText(entry.text) === text
  }
  while (queue.length && queue[0].unconfirmed === true && !matches(queue[0])) dropOptimisticUser(queue[0])
  const at = queue.findIndex(matches)
  if (at < 0) return false
  const entry = queue[at]
  queue.splice(at, 1)
  if (entry.timer) window.clearTimeout(entry.timer)
  const rowAt = state.rows.indexOf(entry.record)
  if (rowAt >= 0) state.rows.splice(rowAt, 1)
  if (entry.record.el.parentNode !== els.rows) {
    orderDropNode(state, entry.record.el)
    const sep = entry.sep
    if (sep && sep.parentNode === els.rows && !sep.nextElementSibling) sep.remove()
    return false
  }
  const oldRow = entry.record.el
  let handoff = null
  if (typeof getComputedStyle === "function" && typeof oldRow.getAnimations === "function") {
    const style = getComputedStyle(oldRow)
    const running = oldRow.getAnimations().find((item) => item.playState !== "finished" && item.playState !== "idle")
    if (style && style.transform && style.transform !== "none" && running) {
      const timing = running.effect && typeof running.effect.getTiming === "function" ? running.effect.getTiming() : null
      const total = timing && typeof timing.duration === "number" ? timing.duration : 420
      const easing = timing && typeof timing.easing === "string" && timing.easing !== "" && timing.easing !== "linear" ? timing.easing : "cubic-bezier(0.33, 1, 0.68, 1)"
      const current = Number(running.currentTime) || 0
      handoff = { transform: style.transform, remaining: Math.max(0, total - current), easing }
    }
  }
  if (rowAt >= 0) state.rows.splice(rowAt, 0, record)
  else state.rows.push(record)
  record.el = oldRow
  orderDropNode(state, oldRow)
  oldRow.classList.remove("row-optimistic")
  if (oldRow.style) oldRow.style.animation = "none"
  if (oldRow.dataset) {
    delete oldRow.dataset.unconfirmed
    if (node.dataset) {
      for (const key of ["seq", "type", "quoteRow", "clientMessageId"]) {
        if (node.dataset[key] !== undefined) oldRow.dataset[key] = node.dataset[key]
      }
    }
    const confirmedId = rawId !== "" ? rawId : entry.clientMessageId
    if (confirmedId !== undefined && confirmedId !== "") oldRow.dataset.clientMessageId = confirmedId
  }
  if (typeof oldRow.removeAttribute === "function") oldRow.removeAttribute("title")
  oldRow.title = ""
  for (const key of Object.keys(node)) {
    if (key.startsWith("__quote")) oldRow[key] = node[key]
  }
  if (typeof record.day === "string") oldRow.__timelineDay = record.day
  oldRow.__timelineDate = record.date
  const oldTime = typeof oldRow.querySelector === "function" ? oldRow.querySelector("time.row-time") : null
  const newTime = typeof node.querySelector === "function" ? node.querySelector("time.row-time") : null
  if (oldTime && newTime) {
    if (newTime.dateTime !== undefined) oldTime.dateTime = newTime.dateTime
    if (typeof newTime.textContent === "string") oldTime.textContent = newTime.textContent
  }
  if (typeof rememberQuotableMessage === "function") rememberQuotableMessage(oldRow, { seq: record.seq, role: "user", text: String(data.text ?? "") })
  orderSeq(state, oldRow, record.seq)
  if (handoff && handoff.remaining > 1 && typeof oldRow.animate === "function") {
    oldRow.animate([{ transform: handoff.transform }, { transform: "none" }], { duration: handoff.remaining, easing: handoff.easing, fill: "none" })
  }
  invalidatePillAnchor()
  scheduleTaskMeasure()
  scheduleStickToBottom()
  return true
}

function hasConfirmedUserMessage(clientMessageId) {
  const id = typeof clientMessageId === "string" ? clientMessageId.trim() : ""
  if (id === "") return false
  const rows = Array.isArray(state.rows) ? state.rows : []
  return rows.some((row) => {
    const el = row && row.el
    if (!el || !el.dataset || el.dataset.clientMessageId !== id) return false
    return !(el.classList && typeof el.classList.contains === "function" && el.classList.contains("row-optimistic"))
  })
}

function partialClockDate() {
  const started = state && state.turn ? toDate(state.turn.startedAt) : null
  return started || new Date(typeof syncedNow === "function" ? syncedNow() : Date.now())
}

function buildPartial() {
  const row = el("div", "row row-agent row-partial")
  const body = el("div", "row-body")
  row.appendChild(body)
  const date = partialClockDate()
  const time = document.createElement("time")
  time.className = "row-time"
  time.dateTime = date.toISOString()
  time.textContent = timeLabel(date)
  placeQuoteClock(row, time, {
    role: "assistant",
    getText: () => partialText() || revealText,
  })
  return { row, body }
}

function clearPartial(force) {
  if (partialHold.text() !== "" && force !== true) return
  partialHold.release()
  revealReset()
  if (!state.partialEl) return
  orderDropNode(state, state.partialEl.row)
  state.partialEl.row.remove()
  state.partialEl = null
  invalidatePillAnchor()
}

function frozenPartials() {
  if (!Array.isArray(state.frozenPartials)) state.frozenPartials = []
  return state.frozenPartials
}

function freezePartialRow() {
  const node = state.partialEl
  if (!node || !node.row) return false
  revealShowAll()
  const text = partialText() || revealText
  node.row.classList.add("row-partial-frozen")
  frozenPartials().push({ row: node.row, text, key: node.row.__timelineKey || "" })
  state.partialEl = null
  partialHold.release()
  revealReset()
  invalidatePillAnchor()
  scheduleStickToBottom()
  return true
}

function completePartialReveal() {
  if (!state.partialEl) return false
  revealShowAll()
  return true
}

function consumeFrozenPartial(text) {
  const list = frozenPartials()
  if (list.length === 0) return false
  const wanted = typeof text === "string" ? text : ""
  let at = wanted === "" ? -1 : list.findIndex((item) => item && item.text === wanted)
  if (at < 0) at = 0
  const [entry] = list.splice(at, 1)
  if (entry && entry.row) {
    orderDropNode(state, entry.row)
    if (typeof entry.row.remove === "function") entry.row.remove()
  }
  invalidatePillAnchor()
  scheduleStickToBottom()
  return true
}

function dropUnclaimedDrafts() {
  const removed = []
  const list = frozenPartials()
  while (list.length > 0) {
    const entry = list.pop()
    if (!entry || !entry.row) continue
    orderDropNode(state, entry.row)
    if (typeof entry.row.remove === "function") entry.row.remove()
    removed.push(entry.row)
  }
  if (state.partialEl && state.partialEl.row) {
    const row = state.partialEl.row
    orderDropNode(state, row)
    if (typeof row.remove === "function") row.remove()
    state.partialEl = null
    partialHold.release()
    revealReset()
    removed.push(row)
    invalidatePillAnchor()
  }
  return removed
}

function partialText() {
  if (partialHold.text() !== "") return partialHold.text()
  return streamingText()
}

const partialHold = createPartialHold({ text: () => partialText() || revealText, showAll: revealShowAll, key: () => (state.turn && state.turn.startedAt) || "" })

function toolStreamAnchor() {
  const streamRows = Array.isArray(state.toolStreamRows) ? state.toolStreamRows : []
  const streamEntries = Array.isArray(state.toolStreamEntries) ? state.toolStreamEntries : []
  for (const row of streamRows) {
    if (!row) continue
    const entry = streamEntries.find((item) => item && item.row === row) || null
    if (entry && entry.sealed === true) continue
    if (row.parentNode === els.rows || row.parentElement === els.rows) return row
    const siblings = els.rows.children
    if (siblings && typeof siblings.indexOf === "function" && siblings.indexOf(row) >= 0) return row
  }
  return null
}

function syncPartial() {
  const text = partialText()
  if (!text) {
    clearPartial()
    return
  }
  if (!state.partialEl) {
    state.partialEl = buildPartial()
    orderLiveNext(state, state.partialEl.row, "partial", "partial", toolStreamAnchor())
    invalidatePillAnchor()
  }
  if (partialHold.text() === "" || state.partialEl.row.parentNode !== els.rows) {
    orderPlaceRow(state, els.rows, state.partialEl.row)
  }
  revealPush(text)
  scheduleStickToBottom()
}

export { claimOptimisticUser, buildPartial, cancelInboxItem, clearPartial, completePartialReveal, consumeFrozenPartial, dropOptimisticUser, dropUnclaimedDrafts, freezePartialRow, hasConfirmedUserMessage, insertOptimisticUser, optimisticUserRows, partialHold, partialText, refreshInbox, renderQueue, restoreQueued, stopFromComposer, syncPartial }
