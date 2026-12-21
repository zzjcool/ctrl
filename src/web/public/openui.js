import { openuiEvaluate, openuiEvaluateAction, openuiLoad } from "./openui-dsl.js"
import { OPENUI_ACTION_RATE_LIMIT, OPENUI_ACTION_RATE_WINDOW_MS } from "./openui-base.js"
import { renderNode } from "./openui-components.js"
import { nodeOf, setAttr, setClass, setHidden, setText } from "./openui-dom.js"

const instances = new WeakMap()
let instanceSeq = 0
let mainSender = null
let focusSender = null

function actionPageNonce() {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") return crypto.randomUUID().slice(0, 8)
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
}

const actionPageId = actionPageNonce()

export function setOpenuiMainSender(handler) {
  mainSender = typeof handler === "function" ? handler : null
}

export function setOpenuiFocusSender(handler) {
  focusSender = typeof handler === "function" ? handler : null
}

function cloneValue(value) {
  if (value === null || typeof value !== "object") return value
  if (Array.isArray(value)) return value.map((item) => cloneValue(item))
  if (value.__openui_pending === true) return value
  const out = {}
  for (const key of Object.keys(value)) {
    if (key === "__proto__" || key === "constructor" || key === "prototype") continue
    out[key] = cloneValue(value[key])
  }
  return out
}

function parentElementOf(node) {
  return node.parentElement ?? node.parentNode ?? null
}

function closestOf(node, selector) {
  let current = node
  while (current) {
    if (typeof current.matches === "function" && current.matches(selector)) return current
    if (typeof current.closest === "function") {
      const found = current.closest(selector)
      if (found) return found
    }
    current = parentElementOf(current)
  }
  return null
}

function viewOf(doc) {
  return doc?.defaultView ?? (typeof window !== "undefined" ? window : null)
}

function openUrl(inst, url) {
  const view = viewOf(inst.doc)
  const open = view !== null && typeof view.open === "function" ? view.open : null
  if (open === null) {
    setStatus(inst, "当前环境无法打开链接", true)
    return
  }
  try {
    open.call(view, url, "_blank", "noopener,noreferrer")
    setStatus(inst, "已在新标签页打开", false)
  } catch {
    setStatus(inst, "无法打开链接", true)
  }
}

function focusIdForHost(host) {
  if (!host || closestOf(host, "#focus-agent") === null) return ""
  const doc = host.ownerDocument ?? null
  const view = viewOf(doc)
  const hash = typeof view?.location?.hash === "string" ? view.location.hash : typeof location !== "undefined" ? location.hash : ""
  const match = /^#\/focus\/([^/]+)\/agent(?:$|[?#])/.exec(hash)
  if (match === null) return ""
  try {
    return decodeURIComponent(match[1])
  } catch {
    return ""
  }
}

function createInstance(host, doc) {
  instanceSeq += 1
  const inst = {
    id: `openui-${instanceSeq}`,
    host,
    doc,
    source: "",
    streaming: false,
    program: null,
    defaults: new Map(),
    states: new Map(),
    stateNames: new Set(),
    entries: new Map(),
    head: null,
    streamNote: null,
    body: null,
    status: null,
    rootEl: null,
    mounted: false,
    sendSeq: 0,
    sending: false,
    sendTimes: [],
    failedKey: "",
    failedText: "",
    busyButtons: new Set(),
    refresh: () => {},
    activate: () => {},
  }
  inst.refresh = () => refreshInstance(inst)
  inst.activate = (entry) => handleButton(inst, entry)
  return inst
}

function ensureMounted(inst) {
  if (inst.mounted) return
  const doc = inst.doc
  const head = nodeOf(doc, "div", "openui-head")
  const tag = nodeOf(doc, "span", "openui-tag", "openui")
  const streamNote = nodeOf(doc, "span", "openui-stream", "")
  streamNote.hidden = true
  head.appendChild(tag)
  head.appendChild(streamNote)
  const body = nodeOf(doc, "div", "openui-body")
  const status = nodeOf(doc, "p", "openui-status", "")
  status.setAttribute("role", "status")
  status.hidden = true
  inst.head = head
  inst.streamNote = streamNote
  inst.body = body
  inst.status = status
  inst.host.replaceChildren(head, body, status)
  inst.mounted = true
}

function setStatus(inst, text, fail) {
  if (!inst.status) return
  setText(inst.status, text)
  const className = fail ? "openui-status is-fail" : "openui-status"
  setClass(inst.status, className)
  setHidden(inst.status, text === "")
}

function showPlaceholder(inst, text) {
  ensureMounted(inst)
  const node = nodeOf(inst.doc, "p", "openui-pending", text)
  if (inst.rootEl !== node) {
    inst.body.replaceChildren(node)
    inst.rootEl = node
  }
  setText(node, text)
}

function degradeHost(inst, note, source) {
  const host = inst.host
  const doc = inst.doc
  const label = nodeOf(doc, "div", "fence-lang", "openui")
  const line = nodeOf(doc, "p", "fence-note disclosure-label", note || "这个交互界面没有渲染，已按原文显示")
  const pre = nodeOf(doc, "pre")
  const code = nodeOf(doc, "code", "fence-code", source)
  pre.appendChild(code)
  setAttr(host, "data-openui-state", "invalid")
  host.removeAttribute("data-openui-src")
  host.removeAttribute("data-openui-streaming")
  host.replaceChildren(label, line, pre)
  inst.mounted = false
  inst.entries.clear()
  inst.rootEl = null
}

function mergeLoaded(inst, loaded) {
  inst.program = loaded.program
  inst.defaults = new Map(loaded.defaults)
  for (const name of loaded.stateNames) inst.stateNames.add(name)
  for (const [name, value] of loaded.defaults) {
    if (!inst.states.has(name)) inst.states.set(name, cloneValue(value))
  }
}

function renderLoaded(inst, loaded) {
  ensureMounted(inst)
  setAttr(inst.host, "data-openui-state", "ok")
  setHidden(inst.streamNote, !inst.streaming)
  if (inst.streaming) setText(inst.streamNote, loaded.root ? "生成中…" : "正在生成交互界面…")
  else setText(inst.streamNote, "")
  if (!loaded.root) {
    showPlaceholder(inst, inst.streaming ? "正在生成交互界面…" : "界面为空")
    return
  }
  const entry = renderNode(inst, loaded.root, "root", { inCard: false })
  if (!entry) {
    showPlaceholder(inst, "界面为空")
    return
  }
  if (inst.rootEl !== entry.el) {
    inst.body.replaceChildren(entry.el)
    inst.rootEl = entry.el
  }
}

export function openuiPaint(host) {
  if (!host || typeof host.getAttribute !== "function") return null
  if (!host.hasAttribute("data-openui-src")) return null
  const doc = host.ownerDocument ?? (typeof document !== "undefined" ? document : null)
  if (!doc) return null
  const source = String(host.getAttribute("data-openui-src") ?? "")
  const streaming = host.getAttribute("data-openui-streaming") === "1"
  let inst = instances.get(host)
  if (!inst) {
    inst = createInstance(host, doc)
    instances.set(host, inst)
  }
  inst.source = source
  inst.streaming = streaming
  const loaded = openuiLoad(source, { streaming, state: inst.states })
  if (!loaded.ok) {
    if (streaming && loaded.fatal !== true) {
      ensureMounted(inst)
      showPlaceholder(inst, "正在生成交互界面…")
      return inst
    }
    degradeHost(inst, loaded.note, source)
    return null
  }
  mergeLoaded(inst, loaded)
  renderLoaded(inst, loaded)
  return inst
}

function refreshInstance(inst) {
  if (!inst.program) return
  const loaded = openuiEvaluate(inst.program, { streaming: inst.streaming, state: inst.states })
  if (!loaded.ok) {
    if (!inst.streaming) degradeHost(inst, loaded.note, inst.source)
    return
  }
  mergeLoaded(inst, loaded)
  renderLoaded(inst, loaded)
}


function handleButton(inst, entry) {
  const desc = entry.desc
  if (!desc || !desc.action || inst.busyButtons.has(entry.key)) return
  const action = openuiEvaluateAction(inst.program, desc.action, inst.states)
  if (!action.ok) {
    setStatus(inst, action.note || "动作无效", true)
    return
  }
  if (action.kind === "set") {
    inst.states.set(action.name, action.value)
    setStatus(inst, "", false)
    refreshInstance(inst)
    return
  }
  if (action.kind === "reset") {
    for (const name of action.names) {
      if (inst.defaults.has(name)) inst.states.set(name, cloneValue(inst.defaults.get(name)))
    }
    setStatus(inst, "", false)
    refreshInstance(inst)
    return
  }
  if (action.kind === "open") {
    openUrl(inst, action.url)
    return
  }
  if (action.kind === "assistant") void sendAssistant(inst, entry, action)
}


function rateAllowed(inst) {
  const now = Date.now()
  inst.sendTimes = inst.sendTimes.filter((at) => now - at < OPENUI_ACTION_RATE_WINDOW_MS)
  if (inst.sendTimes.length >= OPENUI_ACTION_RATE_LIMIT) return false
  inst.sendTimes.push(now)
  return true
}

function nextIdempotencyKey(inst, text) {
  if (inst.failedKey !== "" && inst.failedText === text) return inst.failedKey
  inst.sendSeq += 1
  return `openui-${actionPageId}-${inst.id}-${inst.sendSeq}`
}

async function deliverAction(inst, payload) {
  const focusId = focusIdForHost(inst.host)
  const request = { ...payload, focusId, host: inst.host }
  if (focusId !== "" && focusSender !== null) return await focusSender(request)
  if (mainSender !== null) return await mainSender(request)
  throw new Error("对话发送尚未就绪")
}

async function sendAssistant(inst, entry, action) {
  if (inst.sending || inst.busyButtons.has(entry.key)) return
  if (!rateAllowed(inst)) {
    setStatus(inst, "操作太频繁，请稍候再试", true)
    return
  }
  const key = nextIdempotencyKey(inst, action.text)
  inst.sending = true
  inst.busyButtons.add(entry.key)
  setStatus(inst, "正在发送…", false)
  refreshInstance(inst)
  try {
    await deliverAction(inst, { text: action.text, idempotencyKey: key })
    inst.failedKey = ""
    inst.failedText = ""
    setStatus(inst, focusIdForHost(inst.host) !== "" ? "已发送给 agent" : "已发送给 main", false)
  } catch (error) {
    inst.failedKey = key
    inst.failedText = action.text
    const message = error instanceof Error ? error.message : String(error)
    setStatus(inst, `发送失败：${message}（可重试）`, true)
  } finally {
    inst.sending = false
    inst.busyButtons.delete(entry.key)
    refreshInstance(inst)
  }
}

