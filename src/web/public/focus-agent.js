import { t, onLocaleChange } from "./i18n.js"
import { FOCUS_API, MAX_INPUT_HEIGHT } from "./constants.js"
import { request, messageOf } from "./api.js"
import { state } from "./store.js"
import { el, isEnterKey, isComposingEnter, setBusy, whenPageLoaded } from "./web-utils.js"
import { timeLabel, toDate, absoluteTime } from "./time-format.js"
import { syncedNow } from "./time-sync.js"
import { renderProse } from "./prose.js"
import { createCardFor, callInto, resultInto } from "./cards.js"
import { paintMessage, userLine } from "./timeline.js"
import { openDetail, closeDetail, detailPage } from "./work.js"
import { formatHash } from "./route.js"
import { clearLoading, markLoading, skeletonLine } from "./skeleton.js"
import { agentSkeletonRows } from "./detail-skeleton.js"
import { mountPreviewCards } from "./deliverable-preview.js"
import { setIuiFocusSender } from "./iui.js"

let ACTOR_STATUS_WORD = {
  running: t("tools.running"),
  idle: t("focus.idle"),
  hibernated: t("focus.hibernated"),
  dead: t("tools.stopped"),
}
onLocaleChange(() => { ACTOR_STATUS_WORD = {
  running: t("tools.running"),
  idle: t("focus.idle"),
  hibernated: t("focus.hibernated"),
  dead: t("tools.stopped"),
} })

export function actorStatusWord(value) {
  const key = typeof value === "string" ? value.trim() : ""
  if (key === "") return "—"
  return ACTOR_STATUS_WORD[key] || key
}

export function formatTokenCount(value) {
  const total = typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0
  if (total >= 1000000) return `${(total / 1000000).toFixed(1)}M`
  if (total >= 1000) return `${(total / 1000).toFixed(1)}k`
  return String(total)
}

const FA_LIMIT = 100
const FA_POLL_MS = 2500
const FA_SYNC_MS = 10000
const FA_RELOAD_MS = 200
const FA_SENDERS = { human: "human", main: "main", system: "system", subagent: "subagent" }

let activeAgent = null

let agentWired = false

function focusAgentPath(id) {
  return formatHash("focus", id, "agent")
}

function focusAgentEventsPath(id, limit) {
  const base = `${FOCUS_API}/${encodeURIComponent(id)}/events`
  const value = limit === undefined || limit === null ? 0 : Math.trunc(Number(limit))
  return value > 0 ? `${base}?limit=${value}` : base
}

function focusAgentMessagesPath(id) {
  return `${FOCUS_API}/${encodeURIComponent(id)}/messages`
}

function focusAgentStreamPath(id) {
  return `${FOCUS_API}/${encodeURIComponent(id)}/stream`
}

function focusAgentSender(sender) {
  const key = typeof sender === "string" ? sender.trim().toLowerCase() : ""
  return FA_SENDERS[key] || key || "system"
}

function isFocusAgentOpen() {
  return detailPage() === "focus-agent"
}

function normalizeAgentMessage(entry) {
  return {
    id: entry.id === undefined || entry.id === null ? "" : String(entry.id),
    seq: typeof entry.seq === "number" && Number.isFinite(entry.seq) ? entry.seq : null,
    sender: focusAgentSender(entry.sender),
    mode: typeof entry.mode === "string" && entry.mode !== "" ? entry.mode : "normal",
    text: typeof entry.text === "string" ? entry.text : "",
    createdAt: typeof entry.createdAt === "string" ? entry.createdAt : "",
  }
}

function readAgentActivity(raw) {
  const list = Array.isArray(raw) ? raw : []
  const out = []
  for (const entry of list) {
    if (!entry || typeof entry !== "object") continue
    const kind = typeof entry.kind === "string" ? entry.kind : ""
    if (kind !== "tool_call" && kind !== "tool_result") continue
    out.push({
      kind,
      ts: typeof entry.ts === "string" ? entry.ts : "",
      toolName: typeof entry.toolName === "string" ? entry.toolName : "",
      args: typeof entry.args === "string" ? entry.args : "",
      text: typeof entry.text === "string" ? entry.text : "",
      isError: entry.isError === true,
      ...Object.fromEntries(["machineId", "machineName", "cwd"].filter((key) => typeof entry[key] === "string" && entry[key].trim() !== "").map((key) => [key, entry[key].trim()])),
    })
  }
  return out
}

function readFocusAgentEvents(data) {
  const raw = data && typeof data === "object" ? data : {}
  const view = raw.item && typeof raw.item === "object" ? { ...raw, ...raw.item } : raw
  const list = Array.isArray(raw.messages) ? raw.messages : Array.isArray(view.messages) ? view.messages : []
  const messages = []
  for (const entry of list) {
    if (!entry || typeof entry !== "object") continue
    messages.push(normalizeAgentMessage(entry))
  }
  const activity = readAgentActivity(Array.isArray(raw.activity) ? raw.activity : view.activity)
  return { view, messages, activity }
}

function agentStamp(stamp) {
  const date = toDate(stamp)
  return date === null ? Number.MAX_SAFE_INTEGER : date.getTime()
}

function agentArgsValue(raw) {
  if (raw === "") return null
  try {
    return JSON.parse(raw)
  } catch {
    return raw
  }
}

function agentLocation(entry) {
  return Object.fromEntries(["machineId", "machineName", "cwd"].filter((key) => typeof entry[key] === "string" && entry[key].trim() !== "").map((key) => [key, entry[key].trim()]))
}

function agentToolCard(entry) {
  const name = entry.toolName || "tool"
  const card = createCardFor(name)
  const location = agentLocation(entry)
  if (entry.kind === "tool_call") callInto(card, { name, args: agentArgsValue(entry.args), ...location }, entry.ts)
  else resultInto(card, { name, output: entry.text, ok: entry.isError !== true, ...location }, entry.ts)
  return card
}

function agentToolItems(activity, items, pending) {
  for (const entry of activity) {
    const name = entry.toolName || "tool"
    if (entry.kind === "tool_call") {
      const item = { ts: agentStamp(entry.ts), kind: "tool", entry, card: agentToolCard(entry) }
      const queue = pending.get(name)
      if (queue === undefined) pending.set(name, [item])
      else queue.push(item)
      items.push(item)
      continue
    }
    const queue = pending.get(name)
    const open = queue === undefined ? undefined : queue.shift()
    if (open !== undefined) {
      resultInto(open.card, { name, output: entry.text, ok: entry.isError !== true, ...agentLocation(entry) }, entry.ts)
      open.entry = { ...open.entry, kind: "tool_result" }
      continue
    }
    items.push({ ts: agentStamp(entry.ts), kind: "tool", entry, card: agentToolCard(entry) })
  }
}

function agentTimelineItems(messages, activity) {
  const items = []
  for (const message of messages) items.push({ ts: agentStamp(message.createdAt), kind: "message", message })
  agentToolItems(activity, items, new Map())
  items.sort((left, right) => left.ts - right.ts)
  return items
}

function agentTimeNode(stamp) {
  const time = el("time", "row-time")
  const date = toDate(stamp)
  if (date === null) return time
  time.dateTime = date.toISOString()
  time.textContent = timeLabel(date)
  if (typeof stamp === "string" && stamp !== "") time.title = absoluteTime(stamp)
  return time
}

function agentMetaLine(sender, mode) {
  const meta = el("p", "focus-agent-meta")
  meta.appendChild(el("span", "focus-agent-sender", focusAgentSender(sender)))
  const word = typeof mode === "string" ? mode : ""
  if (word !== "" && word !== "normal") meta.appendChild(el("span", "focus-agent-mode", word))
  return meta
}

function paintAgentText(body, sender, text) {
  if (sender === "human") {
    if (!paintMessage(body, text, userLine)) body.appendChild(el("p", "user-text", text === "" ? "—" : text))
    return
  }
  const prose = el("div", "prose")
  renderProse(prose, text)
  body.appendChild(prose)
  mountPreviewCards(body, text)
}

function focusAgentMessageRow(message) {
  const sender = focusAgentSender(message.sender)
  const rowClass = sender === "human" ? "row row-user focus-agent-row" : "row row-agent focus-agent-row"
  const row = el("div", rowClass)
  row.dataset.sender = sender
  row.dataset.mode = message.mode
  if (message.seq !== null) row.dataset.seq = String(message.seq)
  const body = el("div", "row-body")
  body.appendChild(agentMetaLine(sender, message.mode))
  paintAgentText(body, sender, message.text)
  row.append(body, agentTimeNode(message.createdAt))
  return row
}

function agentItemRow(item) {
  if (item.kind === "message") return focusAgentMessageRow(item.message)
  const row = el("div", "row row-tool focus-agent-row")
  row.dataset.tool = item.entry.toolName || "tool"
  row.dataset.kind = item.entry.kind
  const body = el("div", "row-body")
  body.appendChild(item.card.root)
  row.append(body, agentTimeNode(item.entry.ts))
  return row
}

export function focusAgentLinkEl(item) {
  const id = item !== null && typeof item === "object" && item.id !== undefined && item.id !== null ? String(item.id).trim() : ""
  const link = el("a", "c-btn is-quiet focus-agent-link focus-detail-agent-link", t("focus.chat-with-agent"))
  if (id !== "") {
    link.href = focusAgentPath(id)
    link.dataset.focusId = id
  }
  link.title = t("focus.open-the-agent-chat-for-this-focus")
  return link
}

function agentNodes() {
  const doc = typeof document === "undefined" ? null : document
  const byId = (id) => (doc === null ? null : doc.getElementById(id))
  return {
    root: byId("focus-agent"),
    title: byId("focus-agent-title"),
    status: byId("focus-agent-status"),
    rows: byId("focus-agent-rows"),
    empty: byId("focus-agent-empty"),
    note: byId("focus-agent-note"),
    form: byId("focus-agent-form"),
    input: byId("focus-agent-input"),
    send: byId("focus-agent-send"),
  }
}

function agentItemOf(id) {
  for (const pool of [state.focus, state.focusDoneItems]) {
    const found = (Array.isArray(pool) ? pool : []).find((entry) => entry !== null && typeof entry === "object" && entry.id === id)
    if (found) return found
  }
  const fetched = state.focusFetched instanceof Map ? state.focusFetched.get(id) : null
  return fetched !== null && typeof fetched === "object" ? fetched : null
}

function isAgentActive(session) {
  return activeAgent === session && session.disposed !== true
}

function agentTitle(view) {
  const title = typeof view.title === "string" ? view.title.trim() : ""
  if (title !== "") return title
  const text = typeof view.text === "string" ? view.text : ""
  const line = text.split("\n").map((part) => part.trim()).find((part) => part !== "") || ""
  return line !== "" ? line : typeof view.id === "string" ? view.id : ""
}

function agentStatusText(view) {
  const word = actorStatusWord(view.actorStatus)
  const usage = view.usage && typeof view.usage === "object" ? view.usage : null
  if (usage === null) return t("focus.0-steps-token", [word])
  const num = (value) => (typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0)
  const steps = num(usage.steps)
  const tokens = formatTokenCount(num(usage.promptTokens) + num(usage.completionTokens))
  const model = typeof view.model === "string" ? view.model.trim() : ""
  const head = t("focus.0-1-steps-2-token", [word, steps, tokens])
  return model === "" ? head : `${head} · ${model}`
}

function agentSignature(session) {
  return JSON.stringify([
    session.loaded,
    session.failed,
    session.messages.map((entry) => [entry.id, entry.seq, entry.sender, entry.mode, entry.text, entry.createdAt]),
    session.activity.map((entry) => [entry.kind, entry.ts, entry.toolName, entry.args, entry.text, entry.isError]),
  ])
}

function agentAtBottom(list) {
  if (list === null || typeof list.scrollHeight !== "number" || typeof list.clientHeight !== "number") return true
  const top = Number(list.scrollTop) || 0
  return list.scrollHeight - top - list.clientHeight <= 48
}

function scrollAgentBottom(list) {
  if (list === null || typeof list.scrollHeight !== "number") return
  list.scrollTop = list.scrollHeight
}

function paintAgentRows(session) {
  const list = session.nodes.rows
  const items = agentTimelineItems(session.messages, session.activity)
  const loading = !session.loaded && !session.failed
  if (list !== null) {
    const signature = agentSignature(session)
    if (session.signature !== signature) {
      session.signature = signature
      const stick = session.stick === true || agentAtBottom(list)
      if (items.length > 0) list.replaceChildren(...items.map(agentItemRow))
      else if (loading) list.replaceChildren(...agentSkeletonRows())
      else list.replaceChildren()
      if (stick) scrollAgentBottom(list)
    }
  }
  if (session.nodes.empty !== null) session.nodes.empty.hidden = !(session.loaded && items.length === 0)
}

function agentStatNode(label) {
  const stat = el("span", "focus-agent-stat")
  stat.append(skeletonLine(), el("span", null, label))
  return stat
}

function paintAgentStatus(session) {
  const node = session.nodes.status
  const root = session.nodes.root
  if (node === null) {
    if (session.loaded || session.failed) clearLoading(root)
    return
  }
  if (!session.loaded && !session.failed) {
    if (root !== null) markLoading(root, t("detail-skeleton.loading-chat"))
    const word = el("span", null, `${actorStatusWord(session.view.actorStatus)} · `)
    node.replaceChildren(word, agentStatNode(t("focus.steps")), el("span", null, " · "), agentStatNode("Token"))
    return
  }
  if (root !== null) clearLoading(root)
  node.textContent = agentStatusText(session.view)
}

function paintAgent(session) {
  const nodes = session.nodes
  if (nodes.title !== null) {
    nodes.title.classList.remove("is-skeleton")
    nodes.title.classList.remove("focus-agent-skeleton-title")
    nodes.title.textContent = agentTitle(session.view)
  }
  if (nodes.status !== null) {
    nodes.status.classList.remove("is-skeleton")
    nodes.status.classList.remove("focus-agent-skeleton-status")
  }
  paintAgentStatus(session)
  paintAgentRows(session)
  if (session.loaded || session.failed) clearLoading(nodes.root)
}

function agentNote(session, text) {
  const note = session.nodes.note
  if (note === null) return
  note.hidden = text === ""
  note.textContent = text
}

function applyAgentEvents(session, data) {
  const parsed = readFocusAgentEvents(data)
  session.view = { ...session.view, ...parsed.view }
  session.messages = parsed.messages
  session.activity = parsed.activity
  paintAgent(session)
}

async function loadAgentEvents(session) {
  if (!isAgentActive(session)) return
  session.seq += 1
  const token = session.seq
  try {
    const data = await request(focusAgentEventsPath(session.id, FA_LIMIT), {})
    if (!isAgentActive(session) || token !== session.seq) return
    session.loaded = true
    session.failed = false
    applyAgentEvents(session, data)
    agentNote(session, "")
  } catch (error) {
    if (!isAgentActive(session) || token !== session.seq) return
    session.failed = true
    session.loaded = false
    agentNote(session, t("focus.failed-to-load-chat-0", [messageOf(error)]))
    paintAgent(session)
  }
}

function scheduleAgentSync(session) {
  if (!isAgentActive(session)) return
  const delay = session.sseLive ? FA_SYNC_MS : FA_POLL_MS
  session.pollTimer = window.setTimeout(() => {
    session.pollTimer = null
    void syncAgentOnce(session)
  }, delay)
}

async function syncAgentOnce(session) {
  await loadAgentEvents(session)
  scheduleAgentSync(session)
}

function parseAgentFrame(event) {
  try {
    const raw = JSON.parse(String(event && event.data ? event.data : ""))
    if (typeof raw !== "object" || raw === null) return null
    const focusId = typeof raw.focusId === "string" ? raw.focusId : typeof raw.id === "string" ? raw.id : ""
    return { focusId }
  } catch {
    return null
  }
}

function scheduleAgentReload(session) {
  if (!isAgentActive(session) || session.reloadTimer !== null) return
  session.reloadTimer = window.setTimeout(() => {
    session.reloadTimer = null
    void loadAgentEvents(session)
  }, FA_RELOAD_MS)
}

function eventSourceCtor() {
  if (typeof window !== "undefined" && typeof window.EventSource === "function") return window.EventSource
  if (typeof EventSource === "function") return EventSource
  return null
}

function subscribeAgent(session) {
  scheduleAgentSync(session)
  session.cancelSubscribe = whenPageLoaded(() => {
    if (!isAgentActive(session)) return
    const Source = eventSourceCtor()
    if (Source === null) return
    const source = new Source(focusAgentStreamPath(session.id))
    const onFrame = (event) => {
      if (!isAgentActive(session)) return
      const frame = parseAgentFrame(event)
      if (frame === null) return
      if (frame.focusId !== "" && frame.focusId !== session.id) return
      scheduleAgentReload(session)
    }
    source.addEventListener("focus.actor.event", onFrame)
    source.addEventListener("focus.update", onFrame)
    source.addEventListener("error", () => {
      if (!isAgentActive(session)) return
      session.sseLive = false
      if (session.pollTimer === null) scheduleAgentSync(session)
    })
    session.source = source
    session.sseLive = true
  })
}

function disposeFocusAgent() {
  if (activeAgent === null) return
  const session = activeAgent
  activeAgent = null
  session.disposed = true
  session.seq += 1
  session.cancelSubscribe()
  if (session.source !== null) {
    try {
      session.source.close()
    } catch {
      session.source = null
    }
  }
  if (session.pollTimer !== null) window.clearTimeout(session.pollTimer)
  if (session.reloadTimer !== null) window.clearTimeout(session.reloadTimer)
  session.pollTimer = null
  session.reloadTimer = null
}

export function closeFocusAgent() {
  if (!isFocusAgentOpen()) return false
  return closeDetail()
}

function newAgentSession(id, view) {
  return {
    id,
    view,
    messages: [],
    activity: [],
    nodes: agentNodes(),
    seq: 0,
    disposed: false,
    sending: false,
    stick: true,
    loaded: false,
    failed: false,
    signature: "",
    pollTimer: null,
    reloadTimer: null,
    source: null,
    cancelSubscribe: () => {},
    sseLive: false,
  }
}

export function openFocusAgentPending(id) {
  const wanted = String(id === undefined || id === null ? "" : id).trim()
  if (wanted === "") return false
  disposeFocusAgent()
  const session = newAgentSession(wanted, { id: wanted })
  activeAgent = session
  const opened = openDetail("focus-agent", wanted, () => {
    disposeFocusAgent()
  })
  if (!opened) {
    disposeFocusAgent()
    return false
  }
  agentNote(session, "")
  paintAgent(session)
  return true
}

export function openFocusAgent(id) {
  const wanted = String(id === undefined || id === null ? "" : id).trim()
  if (wanted === "") return false
  const item = agentItemOf(wanted)
  if (item === null) return false
  disposeFocusAgent()
  const session = newAgentSession(wanted, { ...item })
  activeAgent = session
  const opened = openDetail("focus-agent", wanted, () => {
    disposeFocusAgent()
  })
  if (!opened) {
    disposeFocusAgent()
    return false
  }
  agentNote(session, "")
  paintAgent(session)
  void loadAgentEvents(session)
  subscribeAgent(session)
  return true
}

function agentSendBody(session, text) {
  const body = { text, mode: "normal" }
  const actorState = typeof session.view.actorState === "string" ? session.view.actorState : ""
  if (actorState === "done" || actorState === "dropped" || actorState === "stopped") body.reopen = true
  return body
}

function appendSentAgentMessage(session, reply, text) {
  const sent = reply && typeof reply === "object" && reply.message && typeof reply.message === "object" ? normalizeAgentMessage(reply.message) : null
  const message = sent !== null ? sent : { id: "", seq: null, sender: "human", mode: "normal", text, createdAt: new Date(typeof syncedNow === "function" ? syncedNow() : Date.now()).toISOString() }
  const known = session.messages.some(
    (entry) => (message.id !== "" && entry.id === message.id) || (message.seq !== null && entry.seq === message.seq),
  )
  session.messages = known ? session.messages.map((entry) => (entry.id !== "" && entry.id === message.id ? message : entry)) : [...session.messages, message]
  const item = reply && typeof reply === "object" && reply.item && typeof reply.item === "object" ? reply.item : null
  if (item !== null) session.view = { ...session.view, ...item }
  session.signature = ""
  paintAgent(session)
}

async function sendFocusAgentIui(payload) {
  const session = activeAgent
  if (session === null || session.disposed === true) throw new Error(t("focus.chat-closed"))
  const focusId = String(payload && payload.focusId ? payload.focusId : "")
  if (focusId !== "" && focusId !== session.id) throw new Error(t("focus.chat-switched"))
  const value = String(payload && payload.text ? payload.text : "").trim()
  if (value === "") throw new Error(t("focus.message-is-empty"))
  const reply = await request(focusAgentMessagesPath(session.id), { method: "POST", body: agentSendBody(session, value) })
  if (!isAgentActive(session)) return reply
  appendSentAgentMessage(session, reply, value)
  void loadAgentEvents(session)
  return reply
}

setIuiFocusSender(sendFocusAgentIui)

async function sendFocusAgentMessage(text) {
  const session = activeAgent
  if (session === null || session.disposed === true || session.sending === true) return
  const value = String(text === undefined || text === null ? "" : text).trim()
  if (value === "") {
    agentNote(session, t("focus.write-a-message-first-before-sending"))
    return
  }
  session.sending = true
  agentNote(session, "")
  setBusy(session.nodes.send, true)
  let reply
  try {
    reply = await request(focusAgentMessagesPath(session.id), { method: "POST", body: agentSendBody(session, value) })
  } catch (error) {
    if (!isAgentActive(session)) return
    session.sending = false
    setBusy(session.nodes.send, false)
    agentNote(session, t("focus.failed-to-send-message-0", [messageOf(error)]))
    return
  }
  if (!isAgentActive(session)) return
  session.sending = false
  setBusy(session.nodes.send, false)
  if (session.nodes.input !== null) session.nodes.input.value = ""
  session.stick = true
  appendSentAgentMessage(session, reply, value)
  void loadAgentEvents(session)
}

function resizeAgentInput(input) {
  if (input === null || typeof input !== "object" || typeof input.style !== "object") return
  input.style.height = "auto"
  const grown = Math.min(Number(input.scrollHeight) || 0, MAX_INPUT_HEIGHT)
  input.style.height = `${grown}px`
}

function agentLinkTarget(event) {
  const target = event ? event.target : null
  if (target === null || target === undefined || typeof target.closest !== "function") return null
  return target.closest(".focus-agent-link")
}

function agentLinkClick(event) {
  const link = agentLinkTarget(event)
  if (link === null) return
  if (typeof event.stopPropagation === "function") event.stopPropagation()
  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
  if (typeof event.button === "number" && event.button !== 0) return
  const id = link.dataset && link.dataset.focusId !== undefined ? String(link.dataset.focusId) : ""
  if (typeof event.preventDefault === "function") event.preventDefault()
  if (id !== "") openFocusAgent(id)
}

function agentLinkKey(event) {
  const link = agentLinkTarget(event)
  if (link === null) return
  if (typeof event.stopPropagation === "function") event.stopPropagation()
}

function wireFocusAgent() {
  if (agentWired || typeof document === "undefined") return
  agentWired = true
  const nodes = agentNodes()
  if (nodes.form !== null) {
    nodes.form.addEventListener("submit", (event) => {
      if (event && typeof event.preventDefault === "function") event.preventDefault()
      void sendFocusAgentMessage(nodes.input === null ? "" : nodes.input.value)
    })
  }
  if (nodes.rows !== null) {
    nodes.rows.addEventListener("scroll", () => {
      if (activeAgent !== null) activeAgent.stick = agentAtBottom(nodes.rows)
    })
  }
  if (nodes.input !== null) {
    nodes.input.addEventListener("input", () => resizeAgentInput(nodes.input))
    nodes.input.addEventListener("keydown", (event) => {
      if (!isEnterKey(event) || isComposingEnter(event)) return
      if (event.shiftKey === true) return
      if (typeof event.preventDefault === "function") event.preventDefault()
      void sendFocusAgentMessage(nodes.input.value)
    })
  }
  document.addEventListener("click", agentLinkClick, true)
  document.addEventListener("keydown", agentLinkKey, true)
}

wireFocusAgent()
