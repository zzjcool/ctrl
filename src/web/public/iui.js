import { t } from "./i18n.js"
import {
  IUI_ACTION_RATE_LIMIT,
  IUI_ACTION_RATE_WINDOW_MS,
  IUI_ACTION_TEXT_LIMIT,
  IUI_INVALID_NOTE,
  IUI_PENDING_TEXT,
  IUI_STREAM_TEXT,
  iuiClip,
  iuiFormatValue,
  iuiIsCallable,
  iuiSafeUrl,
} from "./iui-base.js"
import { renderIuiTree } from "./iui-components.js"
import { nodeOf, setAttr, setClass, setHidden, setText } from "./iui-dom.js"
import { iuiInvoke } from "./iui-eval.js"
import { parseIui } from "./iui-parse.js"
import { iuiVmRender } from "./iui-vm.js"
import { copyText } from "./clipboard.js"

const instances = new WeakMap()
let instanceSeq = 0
let mainSender = null
let focusSender = null

function actionPageNonce() {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") return crypto.randomUUID().slice(0, 8)
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
}

const actionPageId = actionPageNonce()

export function setIuiMainSender(handler) {
  mainSender = typeof handler === "function" ? handler : null
}

export function setIuiFocusSender(handler) {
  focusSender = typeof handler === "function" ? handler : null
}

function parentOf(node) {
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
    current = parentOf(current)
  }
  return null
}

function viewOf(doc) {
  return doc?.defaultView ?? (typeof window !== "undefined" ? window : null)
}

function createInstance(host, doc) {
  instanceSeq += 1
  return {
    id: `iui-${instanceSeq}`,
    host,
    doc,
    source: "",
    streaming: false,
    parsed: null,
    parsedSource: "",
    states: new Map(),
    setters: new Map(),
    entries: new Map(),
    formEntries: new Map(),
    rootEntry: null,
    head: null,
    streamNote: null,
    body: null,
    status: null,
    mounted: false,
    sending: false,
    lastVnodes: [],
    diagnostics: [],
    sendSeq: 0,
    sendTimes: [],
    failedKey: "",
    failedText: "",
    actions: null,
  }
}

function ensureMounted(inst) {
  if (inst.mounted) return
  const doc = inst.doc
  const head = nodeOf(doc, "div", "iui-head")
  const tag = nodeOf(doc, "span", "iui-tag", "intelligent-ui")
  const streamNote = nodeOf(doc, "span", "iui-stream", "")
  streamNote.hidden = true
  head.appendChild(tag)
  head.appendChild(streamNote)
  const body = nodeOf(doc, "div", "iui-body")
  const status = nodeOf(doc, "p", "iui-status", "")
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
  if (!inst.mounted) ensureMounted(inst)
  if (!inst.status) return
  setText(inst.status, text)
  setClass(inst.status, fail ? "iui-status is-fail" : "iui-status")
  setHidden(inst.status, text === "")
}

function showPlaceholder(inst, text) {
  ensureMounted(inst)
  const node = nodeOf(inst.doc, "p", "iui-pending", text)
  inst.body.replaceChildren(node)
  inst.rootEntry = { type: "root", mounted: [node] }
}

function degradeHost(inst, note, source) {
  const host = inst.host
  const doc = inst.doc
  const label = nodeOf(doc, "div", "fence-lang", "intelligent-ui")
  const line = nodeOf(doc, "p", "fence-note disclosure-label", note || IUI_INVALID_NOTE)
  const pre = nodeOf(doc, "pre")
  const code = nodeOf(doc, "code", "fence-code", source)
  pre.appendChild(code)
  setAttr(host, "data-iui-state", "invalid")
  host.removeAttribute("data-iui-src")
  host.removeAttribute("data-iui-streaming")
  host.replaceChildren(label, line, pre)
  inst.mounted = false
  inst.rootEntry = null
  inst.body = null
  inst.status = null
  inst.entries.clear()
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

function rateAllowed(inst) {
  const now = Date.now()
  inst.sendTimes = inst.sendTimes.filter((at) => now - at < IUI_ACTION_RATE_WINDOW_MS)
  if (inst.sendTimes.length >= IUI_ACTION_RATE_LIMIT) return false
  inst.sendTimes.push(now)
  return true
}

function nextKey(inst, text) {
  if (inst.failedKey !== "" && inst.failedText === text) return inst.failedKey
  inst.sendSeq += 1
  return `iui-${actionPageId}-${inst.id}-${inst.sendSeq}`
}

function deliverAction(inst, payload) {
  const focusId = focusIdForHost(inst.host)
  const request = { ...payload, focusId, host: inst.host }
  if (focusId !== "" && focusSender !== null) return focusSender(request)
  if (mainSender !== null) return mainSender(request)
  throw new Error(t("iui.chat-is-not-ready-to-send-yet"))
}

function normalizeActionText(text) {
  if (typeof text === "string") return text.trim()
  if (text === null || text === undefined) return ""
  return iuiFormatValue(text, IUI_ACTION_TEXT_LIMIT).trim()
}

async function sendNewTurn(inst, rawText) {
  const text = normalizeActionText(rawText)
  if (text === "") {
    setStatus(inst, t("focus.message-is-empty"), true)
    return
  }
  if (inst.sending) return
  if (text.length > IUI_ACTION_TEXT_LIMIT) {
    setStatus(inst, t("iui.message-exceeds-0-characters", [IUI_ACTION_TEXT_LIMIT]), true)
    return
  }
  if (!rateAllowed(inst)) {
    setStatus(inst, t("iui.too-many-operations-please-try-again-later"), true)
    return
  }
  const key = nextKey(inst, text)
  const focus = focusIdForHost(inst.host) !== ""
  inst.sending = true
  setStatus(inst, t("iui.sending"), false)
  refreshInstance(inst)
  try {
    await deliverAction(inst, { text, idempotencyKey: key })
    inst.failedKey = ""
    inst.failedText = ""
    setStatus(inst, focus ? t("iui.sent-to-agent") : t("iui.sent-to-main"), false)
  } catch (error) {
    inst.failedKey = key
    inst.failedText = text
    const message = error instanceof Error ? error.message : String(error)
    setStatus(inst, t("iui.failed-to-send-0-can-retry", [message]), true)
  } finally {
    inst.sending = false
    refreshInstance(inst)
  }
}

const copyRuns = new WeakMap()

async function copyAction(inst, rawText) {
  const text = rawText === null || rawText === undefined ? "" : String(rawText)
  if (text === "") return
  const run = (copyRuns.get(inst) || 0) + 1
  copyRuns.set(inst, run)
  const view = viewOf(inst.doc)
  const result = await copyText(text, { document: inst.doc, window: view })
  if (copyRuns.get(inst) !== run) return
  if (result.ok) {
    setStatus(inst, t("tools.copied"), false)
    return
  }
  const error = result.error
  const message = error instanceof Error ? error.message : t("iui.clipboard-is-unavailable")
  setStatus(inst, t("iui.copy-failed-0", [message]), true)
}

function openUrlAction(inst, rawUrl) {
  if (!iuiSafeUrl(rawUrl)) {
    setStatus(inst, t("iui.link-rejected"), true)
    return
  }
  const view = viewOf(inst.doc)
  const open = view !== null && typeof view.open === "function" ? view.open : null
  if (open === null) {
    setStatus(inst, t("iui.links-cannot-be-opened-in-this-environment"), true)
    return
  }
  try {
    open.call(view, String(rawUrl).trim(), "_blank", "noopener,noreferrer")
    setStatus(inst, t("iui.opened-in-a-new-tab"), false)
  } catch {
    setStatus(inst, t("iui.unable-to-open-link"), true)
  }
}

function makeActions(inst) {
  return {
    issueNewTurn: (text) => {
      void sendNewTurn(inst, text)
    },
    copy: (text) => {
      void copyAction(inst, text)
    },
    openUrl: (url) => {
      openUrlAction(inst, url)
    },
  }
}

function callHandler(inst, handler, args) {
  if (!iuiIsCallable(handler)) return
  try {
    iuiInvoke(handler, Array.isArray(args) ? args : [])
  } catch (error) {
    setStatus(inst, t("capabilities.operation-failed-0", [error instanceof Error ? error.message : String(error)]), true)
  }
}

function collectFormValues(formEl) {
  const values = {}
  const fields = typeof formEl.querySelectorAll === "function" ? formEl.querySelectorAll("[data-iui-name]") : []
  for (const field of fields) {
    const name = field.getAttribute("data-iui-name") ?? ""
    if (name === "") continue
    const tag = String(field.tagName ?? "").toLowerCase()
    if (tag === "input") {
      const type = String(field.getAttribute("type") ?? "text").toLowerCase()
      values[name] = type === "checkbox" || type === "radio" ? Boolean(field.checked) : String(field.value ?? "")
      continue
    }
    if (tag === "select" || tag === "textarea") values[name] = String(field.value ?? "")
  }
  return values
}

function submitForm(inst, el) {
  let current = el
  while (current) {
    const tag = String(current.tagName ?? "").toLowerCase()
    if (tag === "form" && inst.formEntries.has(current)) {
      const entry = inst.formEntries.get(current)
      const values = collectFormValues(current)
      callHandler(inst, entry.handler, [values])
      return
    }
    current = parentOf(current)
  }
}

function evaluate(inst) {
  const env = {
    states: inst.states,
    setters: inst.setters,
    actions: inst.actions,
    diagnostics: [],
    refresh: () => refreshInstance(inst),
  }
  const result = iuiVmRender(inst.parsed, env)
  inst.diagnostics = result.diagnostics
  return result.vnodes
}

function refreshInstance(inst) {
  if (!inst.parsed) return
  try {
    const vnodes = evaluate(inst)
    inst.lastVnodes = vnodes
    renderIuiTree(inst, vnodes)
  } catch (error) {
    if (inst.streaming !== true) degradeHost(inst, t("iui.ui-render-failed-0", [error instanceof Error ? error.message : String(error)]), inst.source)
  }
  return inst
}

export function iuiPaint(host) {
  if (!host || typeof host.getAttribute !== "function") return null
  if (!host.hasAttribute("data-iui-src")) return null
  const doc = host.ownerDocument ?? (typeof document !== "undefined" ? document : null)
  if (!doc) return null
  const source = String(host.getAttribute("data-iui-src") ?? "")
  const streaming = host.getAttribute("data-iui-streaming") === "1"
  let inst = instances.get(host)
  if (!inst) {
    inst = createInstance(host, doc)
    inst.actions = makeActions(inst)
    inst.callHandler = (handler, args) => callHandler(inst, handler, args)
    inst.submitForm = (el) => submitForm(inst, el)
    instances.set(host, inst)
  }
  inst.doc = doc
  inst.source = source
  inst.streaming = streaming
  const changed = inst.parsed === null || inst.parsedSource !== source
  if (changed) {
    inst.parsed = parseIui(source, { streaming })
    inst.parsedSource = source
  }
  const parsed = inst.parsed
  if (parsed.fatal) {
    degradeHost(inst, parsed.note || IUI_INVALID_NOTE, source)
    return null
  }
  if (!streaming && parsed.recovery.length > 0) {
    degradeHost(inst, t("iui.ui-syntax-is-incomplete-showing-raw-text"), source)
    return null
  }
  if (!streaming && parsed.nodes.length === 0) {
    degradeHost(inst, t("iui.this-interactive-ui-is-empty-displaying-the"), source)
    return null
  }
  ensureMounted(inst)
  if (streaming && parsed.nodes.length === 0) {
    setAttr(host, "data-iui-state", "pending")
    showPlaceholder(inst, IUI_PENDING_TEXT)
    setHidden(inst.streamNote, false)
    setText(inst.streamNote, IUI_STREAM_TEXT)
    return inst
  }
  try {
    const vnodes = evaluate(inst)
    inst.lastVnodes = vnodes
    setAttr(host, "data-iui-state", "ok")
    setHidden(inst.streamNote, !streaming)
    setText(inst.streamNote, streaming ? IUI_STREAM_TEXT : "")
    renderIuiTree(inst, vnodes)
    if (inst.diagnostics.length > 0 && parsed.recovery.length > 0 && streaming) {
      setAttr(host, "data-iui-recovery", parsed.recovery.join(","))
    }
    return inst
  } catch (error) {
    if (streaming) {
      showPlaceholder(inst, IUI_PENDING_TEXT)
      return inst
    }
    degradeHost(inst, t("iui.ui-render-failed-0", [error instanceof Error ? error.message : String(error)]), source)
    return null
  }
}
