import { state, els } from "./store.js"
import { el, oneLine } from "./web-utils.js"
import { placeQuoteClock } from "./row-quote.js"
import { createStreamFade } from "./thinking.js"
import { createCard, scheduleTaskMeasure, callInto } from "./cards.js"
import { invalidatePillAnchor, scheduleStickToBottom } from "./scroll.js"
import { orderDropNode, orderLiveNext, orderPlaceRow } from "./timeline-order.js"

let settleTimer = 0

let settled = false

function cancelSettle() {
  if (settleTimer) {
    clearTimeout(settleTimer)
    settleTimer = 0
  }
  settled = false
}

function entries() {
  if (!Array.isArray(state.toolStreamEntries)) state.toolStreamEntries = []
  return state.toolStreamEntries
}

function rows() {
  if (!Array.isArray(state.toolStreamRows)) state.toolStreamRows = []
  return state.toolStreamRows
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

function inRows(node) {
  if (!node || !els.rows) return false
  if (node.parentNode === els.rows || node.parentElement === els.rows) return true
  const children = els.rows.children
  return Boolean(children && typeof children.indexOf === "function" && children.indexOf(node) >= 0)
}

function unregister(card) {
  if (!(state.tools instanceof Map)) return
  for (const [id, mapped] of state.tools) {
    if (mapped === card) state.tools.delete(id)
  }
}

function bindCallId(entry, callId) {
  if (!callId) return
  if (entry.callId && entry.callId !== callId && state.tools instanceof Map && state.tools.get(entry.callId) === entry.card) {
    state.tools.delete(entry.callId)
  }
  entry.callId = callId
  if (state.tools instanceof Map) state.tools.set(callId, entry.card)
}

function labelText(name) {
  return name ? `正在调用 ${name}…` : "正在调用工具…"
}

function entryQuoteText(entry) {
  const args = entry.args ? oneLine(entry.args) : ""
  return args === "" ? `tool ${entry.name || "tool"}` : `tool ${entry.name || "tool"} ${args}`
}

function syncCard(entry) {
  entry.card.root.dataset.streamState = entry.done ? "ready" : "streaming"
  entry.label.textContent = labelText(entry.name)
  entry.note.textContent = entry.done ? "参数已生成，等待执行…" : "正在生成参数…"
  const preview = entry.args ? entry.args.slice(-480) : "…"
  if (entry.fade) entry.fade.setText(preview)
  else entry.argsEl.textContent = preview
}

function makePanel(card) {
  const panel = el("div", "tool-stream")
  const line = el("div", "tool-stream-line")
  const dots = el("span", "tool-stream-dots")
  dots.setAttribute("aria-hidden", "true")
  for (let index = 0; index < 3; index += 1) {
    const dot = el("span", "tool-stream-dot")
    dot.setAttribute("aria-hidden", "true")
    dots.appendChild(dot)
  }
  const label = el("span", "tool-stream-label", labelText(""))
  line.append(dots, label)
  const note = el("div", "tool-stream-note")
  const argsEl = el("pre", "tool-stream-args thinking-viewport")
  const fade = createStreamFade(argsEl, { trackClass: "tool-stream-track", limit: 520, keep: 500 })
  panel.append(line, note, argsEl)
  card.root.insertBefore(panel, card.argsWrap)
  return { panel, label, note, argsEl, fade }
}

function applyFields(entry, tool) {
  if (typeof tool.name === "string" && tool.name !== "" && tool.name !== entry.name) {
    entry.name = tool.name
    entry.card.nameEl.textContent = tool.name
  }
  if (typeof tool.args === "string") entry.args = tool.args
  const chars = Number(tool.chars)
  if (Number.isFinite(chars)) entry.chars = chars
  if (tool.done === true) entry.done = true
}

function insertEntry(entry) {
  const list = entries()
  const rowList = rows()
  list.push(entry)
  rowList.push(entry.row)
  orderLiveNext(state, entry.row, "tool", "tool")
  if (els.rows) orderPlaceRow(state, els.rows, entry.row)
  invalidatePillAnchor()
  scheduleTaskMeasure()
  scheduleStickToBottom()
}

function createEntry(tool, callId, index) {
  const card = createCard(String(tool.name || "tool"))
  card.root.classList.add("is-streaming")
  card.root.dataset.streamState = "streaming"
  const panel = makePanel(card)
  const row = el("div", "row row-tool row-tool-stream")
  row.dataset.type = "tool_stream"
  const body = el("div", "row-body")
  body.appendChild(card.root)
  const reserve = el("time", "row-time row-time-reserve", "\u00a0")
  reserve.setAttribute("aria-hidden", "true")
  row.append(body)
  const entry = {
    index,
    callId: "",
    name: "",
    args: "",
    chars: 0,
    done: false,
    sealed: false,
    row,
    card,
    panel: panel.panel,
    label: panel.label,
    note: panel.note,
    argsEl: panel.argsEl,
    fade: panel.fade,
  }
  card.streamEntry = entry
  card.root.__quoteRow = row
  applyFields(entry, tool)
  bindCallId(entry, callId)
  syncCard(entry)
  placeQuoteClock(row, reserve, { role: "tool", getText: () => entryQuoteText(entry) })
  insertEntry(entry)
  return entry
}

function removeEntry(entry) {
  if (!entry) return
  const list = entries()
  const at = list.indexOf(entry)
  if (at >= 0) list.splice(at, 1)
  const rowList = rows()
  const rowAt = rowList.indexOf(entry.row)
  if (rowAt >= 0) rowList.splice(rowAt, 1)
  if (entry.fade) entry.fade.destroy()
  if (entry.panel) removeNode(entry.panel)
  if (entry.card) {
    entry.card.root.classList.remove("is-streaming")
    delete entry.card.root.dataset.streamState
    delete entry.card.streamEntry
    unregister(entry.card)
  }
  orderDropNode(state, entry.row)
  removeNode(entry.row)
  invalidatePillAnchor()
  scheduleTaskMeasure()
  scheduleStickToBottom()
}

export function applyToolStreamFrame(data) {
  const source = data && typeof data === "object" ? data : null
  if (!source) return
  cancelSettle()
  const tool = source.tool && typeof source.tool === "object" ? source.tool : source
  if (!tool || typeof tool !== "object") return
  const callId = tool.callId === undefined || tool.callId === null ? "" : String(tool.callId)
  const index = Number.isFinite(Number(tool.index)) ? Math.trunc(Number(tool.index)) : 0
  if (callId && state.tools instanceof Map) {
    const official = state.tools.get(callId)
    if (official && !official.streamEntry) return
  }
  const list = entries()
  let entry = callId ? list.find((item) => item.callId === callId) : null
  if (!entry) {
    const sameIndex = list.filter((item) => item.index === index)
    entry = sameIndex.find((item) => item.callId === callId) || (callId === "" ? sameIndex[0] || null : sameIndex.find((item) => item.callId === "") || null)
  }
  if (tool.cancelled === true) {
    if (entry) removeEntry(entry)
    return
  }
  if (!entry) {
    if (tool.done === true) return
    createEntry(tool, callId, index)
    return
  }
  entry.sealed = false
  applyFields(entry, tool)
  if (callId) bindCallId(entry, callId)
  syncCard(entry)
  invalidatePillAnchor()
  scheduleStickToBottom()
}

export function upgradeToolStreamCard(card, data, ts) {
  const entry = card && card.streamEntry ? card.streamEntry : null
  if (!entry) return null
  const incomingId = data && data.callId !== undefined && data.callId !== null ? String(data.callId) : ""
  if (entry.callId && incomingId && entry.callId !== incomingId) return null
  const list = entries()
  const at = list.indexOf(entry)
  if (at >= 0) list.splice(at, 1)
  const rowList = rows()
  const rowAt = rowList.indexOf(entry.row)
  if (rowAt >= 0) rowList.splice(rowAt, 1)
  if (entry.fade) entry.fade.destroy()
  if (entry.panel) removeNode(entry.panel)
  const reserve = entry.row.querySelector ? entry.row.querySelector(".row-time-reserve") : null
  removeNode(reserve)
  card.root.classList.remove("is-streaming")
  delete card.root.dataset.streamState
  entry.row.classList.remove("row-tool-stream")
  delete card.streamEntry
  callInto(card, data, ts)
  invalidatePillAnchor()
  scheduleStickToBottom()
  return entry.row
}

export function claimToolStreamCard(callId, name) {
  const list = entries()
  const wantedId = String(callId ?? "")
  const wantedName = typeof name === "string" ? name : ""
  let entry = wantedId ? list.find((item) => item.callId === wantedId) : null
  if (!entry) {
    entry = list.find((item) => item.callId === "" && (wantedName === "" || item.name === "" || item.name === wantedName))
  }
  if (!entry) return null
  if (wantedId) bindCallId(entry, wantedId)
  return entry.card
}

export function sealToolStreamStep() {
  for (const entry of entries()) entry.sealed = true
}

export function resumeToolStreams() {
  cancelSettle()
}

export function settleToolStreams() {
  cancelSettle()
  if (!Array.isArray(state.toolStreamEntries) || state.toolStreamEntries.length === 0) return
  settled = true
  settleTimer = setTimeout(() => {
    settleTimer = 0
    clearToolStreams()
  }, 1500)
}

export function clearSettledToolStreams() {
  if (!settled) return
  clearToolStreams()
}

export function clearToolStreams() {
  cancelSettle()
  const list = Array.isArray(state.toolStreamEntries) ? state.toolStreamEntries.slice() : []
  const rowList = Array.isArray(state.toolStreamRows) ? state.toolStreamRows.slice() : []
  for (const entry of list) {
    if (entry.fade) entry.fade.destroy()
    if (entry.panel) removeNode(entry.panel)
    if (entry.card) {
      entry.card.root.classList.remove("is-streaming")
      delete entry.card.root.dataset.streamState
      delete entry.card.streamEntry
      unregister(entry.card)
    }
    orderDropNode(state, entry.row)
    removeNode(entry.row)
  }
  for (const row of rowList) {
    orderDropNode(state, row)
    removeNode(row)
  }
  if (Array.isArray(state.toolStreamEntries)) state.toolStreamEntries.length = 0
  if (Array.isArray(state.toolStreamRows)) state.toolStreamRows.length = 0
  if (list.length || rowList.length) {
    invalidatePillAnchor()
    scheduleStickToBottom()
  }
}
