import { scheduleTaskMeasure } from "./cards.js"
import { absorbMarkers } from "./composer-attach.js"
import { OPTIMISTIC_USER_TTL_MS } from "./constants.js"
import { iconMarkup } from "./icons.js"
import { createPartialHold } from "./partial-hold.js"
import { revealReset, revealPush, revealShowAll, revealText } from "./reveal.js"
import { invalidatePillAnchor, scheduleStickToBottom, updateJumpPill } from "./scroll.js"
import { streamingText } from "./thinking.js"
import { el } from "./web-utils.js"

let state
let els
let buildRow
let separator
let updateComposer
let autosize
let sendMessage
let stopWork

export function wireComposerQueue(deps) {
  state = deps.state
  els = deps.els
  buildRow = deps.buildRow
  separator = deps.separator
  updateComposer = deps.updateComposer
  autosize = deps.autosize
  sendMessage = deps.sendMessage
  stopWork = deps.stopWork
}

function queuedMessages() {
  if (!Array.isArray(state.queued)) state.queued = []
  return state.queued
}

function queueRow(text) {
  const row = el("div", "queue-item")
  row.appendChild(el("span", "queue-item-text", text))
  const drop = el("button", "queue-item-drop")
  drop.type = "button"
  drop.title = "移出队列"
  drop.setAttribute("aria-label", `移出队列：${text}`)
  drop.innerHTML = iconMarkup("x")
  drop.addEventListener("click", () => {
    dequeueMessage(text)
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
  const text = row ? row.querySelector(".queue-item-text") : null
  return text ? String(text.textContent) : null
}

function queueFocusRestore(text) {
  if (text === null) return
  for (const row of els.queueText.querySelectorAll(".queue-item")) {
    const label = row.querySelector(".queue-item-text")
    if (!label || String(label.textContent) !== text) continue
    const drop = row.querySelector(".queue-item-drop")
    if (drop) drop.focus()
    return
  }
}

function renderQueue() {
  const items = queuedMessages()
  if (els.queueBar) els.queueBar.hidden = items.length === 0
  if (els.queueCount) els.queueCount.textContent = items.length ? `排队 ${items.length} 条` : ""
  const signature = items.join("\u0000")
  if (!els.queueText || signature === queueRenderSignature) return
  const focusText = queueFocusKey()
  queueRenderSignature = signature
  els.queueText.replaceChildren(...items.map(queueRow))
  queueFocusRestore(focusText)
}

function enqueueMessage(text) {
  if (!text) return
  queuedMessages().push(text)
  renderQueue()
  updateComposer()
}

function requeueMessage(text) {
  if (!text) return
  queuedMessages().unshift(text)
  renderQueue()
  updateComposer()
}

function dequeueMessage(text) {
  const items = queuedMessages()
  const at = items.indexOf(text)
  if (at < 0) return false
  items.splice(at, 1)
  renderQueue()
  updateComposer()
  return true
}

function clearQueue() {
  const items = queuedMessages()
  if (items.length === 0) return false
  items.splice(0, items.length)
  renderQueue()
  updateComposer()
  return true
}

function restoreQueued() {
  const items = queuedMessages()
  if (items.length === 0) return false
  const text = items.join("\n")
  clearQueue()
  const draft = els.input.value
  els.input.value = absorbMarkers(draft === "" ? text : `${draft}\n${text}`)
  autosize()
  els.input.focus()
  updateComposer()
  return true
}

function flushQueue() {
  const items = queuedMessages()
  if (items.length === 0) return false
  if (state.turn && state.turn.running) return false
  if (state.sending) return false
  const text = items.shift()
  renderQueue()
  void sendMessage(text)
  return true
}

function stopFromComposer() {
  restoreQueued()
  void stopWork()
}

function optimisticUserRows() {
  if (!Array.isArray(state.optimisticRows)) state.optimisticRows = []
  return state.optimisticRows
}

function insertOptimisticUser(text) {
  if (!text || text.startsWith("[ctrl]")) return null
  const record = buildRow({ type: "user_message", data: { text }, ts: new Date().toISOString() })
  if (!record || !record.el) return null
  record.el.classList.add("row-optimistic")
  const prev = state.rows.length ? state.rows[state.rows.length - 1] : null
  const sep = prev && prev.day === record.day ? null : separator(record.date, record.day)
  if (sep) els.rows.appendChild(sep)
  els.rows.appendChild(record.el)
  state.rows.push(record)
  const entry = { text, record, sep, timer: 0, unconfirmed: false }
  optimisticUserRows().push(entry)
  entry.timer = window.setTimeout(() => markUnconfirmedUser(entry), OPTIMISTIC_USER_TTL_MS)
  invalidatePillAnchor()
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
  node.title = "未确认：这条消息还没收到服务端确认。服务端补上就转为正常，确认丢失才移出时间线"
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
  const text = String(data.text ?? "")
  while (queue.length && queue[0].unconfirmed === true && queue[0].text !== text) dropOptimisticUser(queue[0])
  const entry = queue[0]
  if (!entry || entry.text !== text) return false
  queue.shift()
  if (entry.timer) window.clearTimeout(entry.timer)
  const at = state.rows.indexOf(entry.record)
  if (at >= 0) state.rows.splice(at, 1)
  if (entry.record.el.parentNode !== els.rows) {
    const sep = entry.sep
    if (sep && sep.parentNode === els.rows && !sep.nextElementSibling) sep.remove()
    return false
  }
  if (at >= 0) state.rows.splice(at, 0, record)
  else state.rows.push(record)
  els.rows.insertBefore(node, entry.record.el)
  entry.record.el.remove()
  invalidatePillAnchor()
  scheduleTaskMeasure()
  scheduleStickToBottom()
  return true
}

function buildPartial() {
  const row = el("div", "row row-agent row-partial")
  const body = el("div", "row-body")
  row.appendChild(body)
  return { row, body }
}

function clearPartial(force) {
  if (partialHold.text() !== "" && force !== true) return
  partialHold.release()
  revealReset()
  if (!state.partialEl) return
  state.partialEl.row.remove()
  state.partialEl = null
  invalidatePillAnchor()
}

function partialText() {
  if (partialHold.text() !== "") return partialHold.text()
  return streamingText()
}

const partialHold = createPartialHold({ text: () => partialText() || revealText, showAll: revealShowAll, key: () => (state.turn && state.turn.startedAt) || "" })

function syncPartial() {
  const text = partialText()
  if (!text) {
    clearPartial()
    return
  }
  if (!state.partialEl) {
    state.partialEl = buildPartial()
    invalidatePillAnchor()
  }
  if (partialHold.text() === "" && els.rows.lastElementChild !== state.partialEl.row) els.rows.appendChild(state.partialEl.row)
  revealPush(text)
  scheduleStickToBottom()
}

export { claimOptimisticUser, buildPartial, clearPartial, dequeueMessage, dropOptimisticUser, enqueueMessage, flushQueue, insertOptimisticUser, optimisticUserRows, partialHold, partialText, queuedMessages, renderQueue, requeueMessage, restoreQueued, stopFromComposer, syncPartial }
