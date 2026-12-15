import { FOCUS_API } from "./constants.js"
import { request, messageOf } from "./api.js"
import { el, isEnterKey, isComposingEnter } from "./web-utils.js"
import { skeletonLine, skeletonRows } from "./skeleton.js"

export const FOCUS_DIRECT_HEADING = "直通工作台"
export const FOCUS_DIRECT_PLACEHOLDER = "直接对这个 Focus 说…"
export const FOCUS_DIRECT_POLL_MS = 2500
const FOCUS_DIRECT_SYNC_MS = 10000
const FOCUS_DIRECT_LIMIT = 50
const FOCUS_DIRECT_ACTIVITY_MAX = 80
const FOCUS_DIRECT_TEXT_MAX = 400
const FOCUS_DIRECT_ARGS_MAX = 160

const ACTOR_STATUS_WORD = {
  running: "运行中",
  idle: "空闲",
  hibernated: "已休眠",
  dead: "已停止",
}

const SENDER_WORD = {
  main: "main",
  human: "human",
  system: "focus",
  focus: "focus",
  subagent: "subagent",
}

const ACTIVITY_KINDS = ["thinking", "text", "tool_call", "tool_result", "user"]

const ACTIVITY_WORD = {
  thinking: "思考",
  text: "回复",
  tool_call: "工具",
  tool_result: "结果",
  user: "你",
}

let activeSession = null

export function focusEventsPath(id, limit) {
  const base = `${FOCUS_API}/${encodeURIComponent(id)}/events`
  const value = limit === undefined || limit === null ? 0 : Math.trunc(Number(limit))
  return value > 0 ? `${base}?limit=${value}` : base
}

export function focusStreamPath(id) {
  return `${FOCUS_API}/${encodeURIComponent(id)}/stream`
}

export function focusMessagesPath(id) {
  return `${FOCUS_API}/${encodeURIComponent(id)}/messages`
}

export function focusAbortPath(id) {
  return `${FOCUS_API}/${encodeURIComponent(id)}/abort`
}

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

function senderWord(value) {
  const key = typeof value === "string" ? value.trim() : ""
  if (key === "") return "focus"
  return SENDER_WORD[key] || key
}

function checkText(check) {
  if (typeof check === "string") return check.trim()
  if (!check || typeof check !== "object") return ""
  const kind = typeof check.kind === "string" ? check.kind.trim() : ""
  const label = typeof check.label === "string" ? check.label.trim() : ""
  const target =
    typeof check.run === "string"
      ? check.run
      : typeof check.path === "string"
        ? check.path
        : typeof check.url === "string"
          ? check.url
          : typeof check.sha === "string"
            ? check.sha
            : ""
  const expect = typeof check.expect === "string" && check.expect.trim() !== "" ? ` => ${check.expect.trim()}` : ""
  const head = label || kind || "check"
  return `${head}${target.trim() === "" ? "" : ` ${target.trim()}`}${expect}`.trim()
}

function checksOf(view) {
  const list = Array.isArray(view.checks) ? view.checks : []
  return list.map(checkText).filter((line) => line !== "")
}

function activityEntry(raw) {
  if (!raw || typeof raw !== "object") return null
  const kind = ACTIVITY_KINDS.includes(raw.kind) ? raw.kind : ""
  if (kind === "") return null
  const entry = { kind }
  if (typeof raw.ts === "string" && raw.ts !== "") entry.ts = raw.ts
  if (typeof raw.toolName === "string" && raw.toolName !== "") entry.toolName = raw.toolName
  if (typeof raw.args === "string" && raw.args !== "") entry.args = raw.args
  if (typeof raw.text === "string" && raw.text !== "") entry.text = raw.text
  if (raw.isError === true) entry.isError = true
  return entry
}

function readActivity(list) {
  const items = Array.isArray(list) ? list : []
  const out = []
  for (const raw of items) {
    const entry = activityEntry(raw)
    if (entry !== null) out.push(entry)
  }
  return out
}

export function readFocusEvents(data) {
  const raw = data && typeof data === "object" ? data : {}
  const view = raw.item && typeof raw.item === "object" ? { ...raw, ...raw.item } : raw
  const list = Array.isArray(raw.messages) ? raw.messages : Array.isArray(view.messages) ? view.messages : []
  const messages = []
  for (const entry of list) {
    if (!entry || typeof entry !== "object") continue
    const text = typeof entry.text === "string" ? entry.text : ""
    messages.push({
      id: entry.id === undefined || entry.id === null ? "" : String(entry.id),
      seq: typeof entry.seq === "number" && Number.isFinite(entry.seq) ? entry.seq : null,
      sender: senderWord(entry.sender),
      mode: typeof entry.mode === "string" ? entry.mode : "normal",
      text,
      createdAt: typeof entry.createdAt === "string" ? entry.createdAt : "",
    })
  }
  const activity = readActivity(Array.isArray(raw.activity) ? raw.activity : view.activity)
  return { view, messages, activity }
}

function metaRow(key, value) {
  const detail = el("dd", "focus-direct-value")
  if (typeof value === "string") detail.textContent = value
  else if (Array.isArray(value)) detail.append(...value)
  else detail.append(value)
  return [el("dt", "focus-direct-key", key), detail]
}

function checksValue(checks) {
  if (checks.length === 0) return "无"
  const list = el("ul", "focus-direct-checks")
  for (const line of checks) list.append(el("li", "focus-direct-check", line))
  return list
}

function renderMeta(session) {
  const view = session.view
  const rows = [
    ["Actor", actorStatusWord(view.actorStatus)],
    ["仓库", typeof view.repo === "string" && view.repo.trim() !== "" ? view.repo.trim() : "—"],
    ["阶段", typeof view.stageSummary === "string" && view.stageSummary.trim() !== "" ? view.stageSummary.trim() : "—"],
    ["验收", checksValue(checksOf(view))],
  ]
  if (view.deployRequired === true) rows.push(["部署", "需要"])
  const nodes = []
  for (const [key, value] of rows) nodes.push(...metaRow(key, value))
  session.nodes.meta.replaceChildren(...nodes)
}

function usageNumbers(view) {
  const usage = view.usage && typeof view.usage === "object" ? view.usage : null
  if (usage === null) return null
  const num = (value) => (typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0)
  return {
    steps: num(usage.steps),
    tokens: num(usage.promptTokens) + num(usage.completionTokens),
  }
}

function stopButton(session) {
  const button = el("button", "focus-direct-stop", "停止")
  button.type = "button"
  button.addEventListener("click", () => void abortSession(session, button))
  return button
}

function statNode(waiting, text) {
  const node = el("span", waiting ? "focus-direct-stat is-skeleton" : "focus-direct-stat")
  if (waiting) node.append(skeletonLine(), el("span", null, text))
  else node.textContent = text
  return node
}

function statusNodes(session) {
  const view = session.view
  const running = view.actorStatus === "running"
  const dot = el("span", running ? "focus-direct-dot is-running" : "focus-direct-dot")
  dot.setAttribute("aria-hidden", "true")
  if (typeof view.actorStatus === "string") dot.dataset.status = view.actorStatus
  const nodes = [dot, el("span", "focus-direct-word", actorStatusWord(view.actorStatus))]
  const numbers = usageNumbers(view)
  const waiting = !session.loaded && !session.failed && numbers === null
  nodes.push(statNode(waiting, numbers === null ? (waiting ? "步" : "— 步") : `${numbers.steps} 步`))
  nodes.push(statNode(waiting, numbers === null ? (waiting ? "Token" : "— Token") : `${formatTokenCount(numbers.tokens)} Token`))
  const model = typeof view.model === "string" ? view.model.trim() : ""
  if (model !== "") nodes.push(el("span", "focus-direct-model", model))
  if (running) nodes.push(stopButton(session))
  return nodes
}

function renderStatus(session) {
  session.nodes.status.replaceChildren(...statusNodes(session))
}

function clipActivity(value, max) {
  const flat = String(value ?? "")
    .replace(/\s+/gu, " ")
    .trim()
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat
}

function activityLine(entry) {
  if (entry.kind === "tool_call") {
    const name = entry.toolName || "tool"
    return entry.args ? `${name}: ${entry.args}` : name
  }
  return entry.text || entry.toolName || "—"
}

function activityRow(entry, index) {
  const row = el("li", "focus-direct-activity-row")
  row.dataset.kind = entry.kind
  row.dataset.index = String(index)
  if (entry.toolName) row.dataset.tool = entry.toolName
  if (entry.kind === "tool_result" && entry.isError === true) row.dataset.error = "true"
  const kind = el("span", "focus-direct-activity-kind", ACTIVITY_WORD[entry.kind] || entry.kind)
  const text = el("p", "focus-direct-activity-text", activityLine(entry))
  row.append(kind, text)
  return row
}

function renderActivity(session) {
  const list = session.nodes.activity
  if (session.activity.length === 0) {
    if (!session.loaded && !session.failed) list.replaceChildren(...skeletonRows("li", "focus-direct-activity-row is-skeleton", "focus-direct-activity-text", 4, "正在读取活动"))
    else if (session.loaded) list.replaceChildren(el("li", "focus-direct-activity-empty", "还没有活动"))
    else list.replaceChildren()
    return
  }
  list.replaceChildren(...session.activity.map(activityRow))
}

function appendActivity(session, entry) {
  session.activity = [...session.activity, entry].slice(-FOCUS_DIRECT_ACTIVITY_MAX)
  renderActivity(session)
}

function messageRow(message, index) {
  const row = el("li", "focus-direct-message")
  row.dataset.sender = message.sender
  row.dataset.mode = message.mode
  if (message.id !== "") row.dataset.id = message.id
  if (message.seq !== null) row.dataset.seq = String(message.seq)
  row.append(
    el("span", "focus-direct-sender", message.sender),
    el("p", "focus-direct-text", message.text === "" ? "—" : message.text),
  )
  row.dataset.index = String(index)
  return row
}

function renderMessages(session) {
  const list = session.nodes.messages
  if (session.messages.length === 0) {
    if (!session.loaded && !session.failed) list.replaceChildren(...skeletonRows("li", "focus-direct-message is-skeleton", "focus-direct-text", 3, "正在读取消息"))
    else if (session.loaded) list.replaceChildren(el("li", "focus-direct-empty", "还没有消息"))
    else list.replaceChildren()
    return
  }
  list.replaceChildren(...session.messages.map(messageRow))
}

function setNote(session, text) {
  const note = session.nodes.note
  note.hidden = text === ""
  note.textContent = text
}

function isActive(session) {
  return activeSession === session && !session.disposed
}

function applyEvents(session, data) {
  const { view, messages, activity } = readFocusEvents(data)
  session.view = { ...session.view, ...view }
  session.messages = messages
  session.activity = activity
  renderStatus(session)
  renderActivity(session)
  renderMeta(session)
  renderMessages(session)
}

function applyItemView(session, item) {
  if (!item || typeof item !== "object") return
  session.view = { ...session.view, ...item }
  renderStatus(session)
  renderMeta(session)
}

function appendSentMessage(session, reply, text, mode) {
  const sent = reply && reply.message && typeof reply.message === "object" ? reply.message : null
  if (sent !== null) {
    const normalized = readFocusEvents({ messages: [sent] }).messages[0]
    if (normalized && !session.messages.some((entry) => (entry.id !== "" && entry.id === normalized.id) || (entry.seq !== null && entry.seq === normalized.seq))) {
      session.messages.push(normalized)
    } else if (normalized) {
      session.messages = session.messages.map((entry) =>
        (entry.id !== "" && entry.id === normalized.id) || (entry.seq !== null && entry.seq === normalized.seq) ? normalized : entry,
      )
    }
    renderMessages(session)
    return
  }
  session.messages.push({ id: "", seq: null, sender: "human", mode, text, createdAt: "" })
  renderMessages(session)
}

async function loadSession(session) {
  if (!isActive(session)) return
  session.seq += 1
  const token = session.seq
  try {
    const data = await request(focusEventsPath(session.id), {})
    if (!isActive(session) || token !== session.seq) return
    session.loaded = true
    session.failed = false
    applyEvents(session, data)
    setNote(session, "")
    session.noteKind = ""
  } catch (error) {
    if (!isActive(session) || token !== session.seq) return
    session.failed = true
    session.loaded = false
    renderStatus(session)
    renderActivity(session)
    renderMessages(session)
    session.noteKind = "load"
    setNote(session, `拉不到：${messageOf(error)}`)
  }
}

function scheduleSync(session) {
  if (!isActive(session)) return
  const delay = session.sseLive ? FOCUS_DIRECT_SYNC_MS : FOCUS_DIRECT_POLL_MS
  session.pollTimer = window.setTimeout(() => {
    session.pollTimer = null
    void syncOnce(session)
  }, delay)
}

async function syncOnce(session) {
  await loadSession(session)
  scheduleSync(session)
}

function parseFrame(event) {
  try {
    const raw = JSON.parse(String(event && event.data ? event.data : ""))
    if (typeof raw !== "object" || raw === null) return null
    const focusId = typeof raw.focusId === "string" ? raw.focusId : typeof raw.id === "string" ? raw.id : ""
    const kind = typeof raw.kind === "string" ? raw.kind : ""
    const data = raw.data && typeof raw.data === "object" && !Array.isArray(raw.data) ? raw.data : {}
    return { focusId, kind, data }
  } catch {
    return null
  }
}

function frameText(data) {
  if (typeof data.text === "string" && data.text !== "") return data.text
  if (typeof data.delta === "string") return data.delta
  return ""
}

function toolFrameText(data) {
  const name = typeof data.toolName === "string" ? data.toolName.trim() : ""
  const raw = data.result === undefined ? data.output : data.result
  const out = typeof raw === "string" ? raw : raw === undefined ? "" : JSON.stringify(raw)
  return { name, out }
}

function activityFromFrame(kind, data) {
  if (kind === "tool_call") {
    const name = typeof data.toolName === "string" ? data.toolName.trim() : typeof data.name === "string" ? data.name.trim() : ""
    const rawArgs = data.args === undefined ? data.arguments : data.args
    const args = typeof rawArgs === "string" ? rawArgs : rawArgs === undefined ? "" : JSON.stringify(rawArgs)
    return {
      kind,
      ...(name === "" ? {} : { toolName: name }),
      ...(args === "" ? {} : { args: clipActivity(args, FOCUS_DIRECT_ARGS_MAX) }),
    }
  }
  if (kind === "tool_result") {
    const { name, out } = toolFrameText(data)
    return {
      kind,
      ...(name === "" ? {} : { toolName: name }),
      ...(out === "" ? {} : { text: clipActivity(out, FOCUS_DIRECT_TEXT_MAX) }),
      ...(data.isError === true ? { isError: true } : {}),
    }
  }
  const text = clipActivity(frameText(data), FOCUS_DIRECT_TEXT_MAX)
  if (text === "") return null
  return { kind, text }
}

function applyFrame(session, frame) {
  if (frame.kind === "turn_start") {
    session.view = { ...session.view, actorStatus: "running" }
    renderStatus(session)
    return true
  }
  if (frame.kind === "turn_end") {
    session.view = { ...session.view, actorStatus: "idle" }
    renderStatus(session)
    return true
  }
  if (!["thinking", "text", "tool_call", "tool_result"].includes(frame.kind)) return false
  const entry = activityFromFrame(frame.kind, frame.data)
  if (entry !== null) appendActivity(session, entry)
  return true
}

function eventSourceCtor() {
  if (typeof window !== "undefined" && typeof window.EventSource === "function") return window.EventSource
  if (typeof EventSource === "function") return EventSource
  return null
}

function subscribeSession(session) {
  scheduleSync(session)
  const Source = eventSourceCtor()
  if (Source === null) return
  const source = new Source(focusStreamPath(session.id))
  const onFrame = (event) => {
    if (!isActive(session)) return
    const frame = parseFrame(event)
    if (frame === null) return
    if (frame.focusId !== "" && frame.focusId !== session.id) return
    if (applyFrame(session, frame)) return
    void loadSession(session)
  }
  source.addEventListener("focus.actor.event", onFrame)
  source.addEventListener("focus.update", onFrame)
  source.addEventListener("error", () => {
    if (!isActive(session)) return
    session.sseLive = false
    if (session.pollTimer === null) scheduleSync(session)
  })
  session.source = source
  session.sseLive = true
}

export function disposeFocusDirect() {
  if (activeSession === null) return
  const session = activeSession
  activeSession = null
  session.disposed = true
  session.seq += 1
  if (session.source !== null) {
    try {
      session.source.close()
    } catch {
      session.source = null
    }
  }
  if (session.pollTimer !== null) window.clearTimeout(session.pollTimer)
  session.pollTimer = null
}

function setButtonBusy(button, base, busy) {
  button.disabled = busy
  button.setAttribute("aria-busy", busy ? "true" : "false")
  button.className = busy ? `${base} is-busy` : base
}

async function abortSession(session, button) {
  if (!isActive(session) || session.aborting) return
  session.aborting = true
  setButtonBusy(button, "focus-direct-stop", true)
  try {
    await request(focusAbortPath(session.id), { method: "POST", body: {} })
  } catch (error) {
    if (!isActive(session)) return
    session.aborting = false
    setButtonBusy(button, "focus-direct-stop", false)
    setNote(session, `停不下：${messageOf(error)}`)
    return
  }
  if (!isActive(session)) return
  session.aborting = false
  session.view = { ...session.view, actorStatus: "idle" }
  renderStatus(session)
  if (typeof session.onChanged === "function") session.onChanged()
  void loadSession(session)
}

async function sendMessage(session, input, mode) {
  if (!isActive(session) || session.sending) return
  const text = String(input.value || "").trim()
  if (text === "") {
    session.noteKind = "send"
    setNote(session, "先写一句再发送")
    return
  }
  session.sending = true
  session.noteKind = "send"
  setNote(session, "")
  setButtonBusy(session.nodes.send, "focus-direct-send", true)
  setButtonBusy(session.nodes.redirect, "focus-direct-redirect", true)
  let reply
  try {
    reply = await request(focusMessagesPath(session.id), { method: "POST", body: { text, mode } })
  } catch (error) {
    if (!isActive(session)) return
    session.sending = false
    setButtonBusy(session.nodes.send, "focus-direct-send", false)
    setButtonBusy(session.nodes.redirect, "focus-direct-redirect", false)
    setNote(session, `没发上：${messageOf(error)}`)
    return
  }
  if (!isActive(session)) return
  session.sending = false
  input.value = ""
  setButtonBusy(session.nodes.send, "focus-direct-send", false)
  setButtonBusy(session.nodes.redirect, "focus-direct-redirect", false)
  applyItemView(session, reply && reply.item)
  appendSentMessage(session, reply, text, mode)
  session.noteKind = ""
  if (typeof session.onChanged === "function") session.onChanged()
  void loadSession(session)
}

function buildNodes() {
  const status = el("div", "focus-direct-status")
  const activity = el("ol", "focus-direct-activity")
  activity.setAttribute("aria-label", "活动")
  const meta = el("dl", "focus-direct-meta")
  const messages = el("ul", "focus-direct-messages")
  const form = el("form", "focus-direct-form")
  const input = el("input", "focus-direct-input")
  input.type = "text"
  input.autocomplete = "off"
  input.placeholder = FOCUS_DIRECT_PLACEHOLDER
  input.setAttribute("aria-label", "直接对这个 Focus 说")
  const send = el("button", "focus-direct-send", "发送")
  send.type = "button"
  const redirect = el("button", "focus-direct-redirect", "改方向")
  redirect.type = "button"
  form.append(input, send, redirect)
  const note = el("p", "focus-direct-note")
  note.hidden = true
  note.setAttribute("role", "alert")
  return { status, activity, meta, messages, form, input, send, redirect, note }
}

function wireSession(session) {
  const { form, input, send, redirect } = session.nodes
  send.addEventListener("click", () => void sendMessage(session, input, "normal"))
  redirect.addEventListener("click", () => void sendMessage(session, input, "redirect"))
  form.addEventListener("submit", (event) => {
    event.preventDefault()
    void sendMessage(session, input, "normal")
  })
  input.addEventListener("keydown", (event) => {
    if (!isEnterKey(event) || isComposingEnter(event)) return
    event.preventDefault()
    void sendMessage(session, input, "normal")
  })
}

export function focusDirectSection(item, options) {
  disposeFocusDirect()
  const nodes = buildNodes()
  const section = el("section", "focus-detail-section focus-direct-section")
  section.append(
    el("h3", "focus-detail-heading", FOCUS_DIRECT_HEADING),
    nodes.status,
    nodes.activity,
    nodes.meta,
    nodes.messages,
    nodes.form,
    nodes.note,
  )
  const session = {
    id: typeof item.id === "string" ? item.id : "",
    view: {},
    messages: [],
    activity: [],
    nodes,
    seq: 0,
    disposed: false,
    loaded: false,
    failed: false,
    sending: false,
    aborting: false,
    noteKind: "",
    pollTimer: null,
    source: null,
    sseLive: false,
    onChanged: options && options.onChanged,
  }
  activeSession = session
  applyItemView(session, item)
  renderActivity(session)
  renderMessages(session)
  wireSession(session)
  subscribeSession(session)
  if (session.id !== "") void loadSession(session)
  return section
}
