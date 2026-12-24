import { API, API_ROOT, AUTH_STATUS_API, AUTH_LOGIN_API } from "./constants.js"
import { createOverlay } from "./overlay.js"
import { state, els } from "./store.js"
import { setBusy } from "./web-utils.js"

const authSignals = { lockForAuth: () => {}, unlockForAuth: () => {} }

const connectionSignals = { state: () => {} }

function connectConnection(handler) {
  connectionSignals.state = typeof handler === "function" ? handler : () => {}
}

function connectAuthLock(wiring) {
  for (const [name, handler] of Object.entries(wiring)) {
    if (!(name in authSignals)) throw new Error(`unknown auth signal ${name}`)
    authSignals[name] = handler
  }
}

function messageOf(error) {
  if (error && typeof error.message === "string" && error.message) return error.message
  return String(error)
}

const REQUEST_TIMEOUT_MS = 20_000

const LONG_REQUEST_MS = 30 * 60 * 1000

function timeoutOf(options) {
  const asked = options && Number(options.timeoutMs)
  if (Number.isFinite(asked) && asked > 0) return asked
  return REQUEST_TIMEOUT_MS
}

function timeoutError(ms) {
  const error = new Error(`请求超时：${Math.max(1, Math.round(ms / 1000))} 秒内未收到响应`)
  error.code = "timeout"
  error.timeoutMs = ms
  return error
}

async function request(fullPath, options) {
  const init = {
    method: (options && options.method) || "GET",
    headers: { accept: "application/json" },
  }
  if (options && options.body !== undefined) {
    init.headers["content-type"] = "application/json"
    init.body = JSON.stringify(options.body)
  }
  const timeoutMs = timeoutOf(options)
  const controller = new AbortController()
  const external = options && options.signal
  let externalAbort = null
  if (external) {
    if (external.aborted) controller.abort()
    else if (typeof external.addEventListener === "function") {
      externalAbort = () => controller.abort()
      external.addEventListener("abort", externalAbort, { once: true })
    }
  }
  init.signal = controller.signal
  let timer = null
  let expired = false
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => {
      expired = true
      reject(timeoutError(timeoutMs))
      controller.abort()
    }, timeoutMs)
  })
  let response
  let raw
  try {
    response = await Promise.race([fetch(fullPath, init), deadline])
    raw = await Promise.race([response.text(), deadline])
  } catch (error) {
    throw expired ? timeoutError(timeoutMs) : error
  } finally {
    clearTimeout(timer)
    if (external && externalAbort !== null && typeof external.removeEventListener === "function") {
      external.removeEventListener("abort", externalAbort)
    }
  }
  let data = null
  if (raw) {
    try {
      data = JSON.parse(raw)
    } catch {
      data = { raw }
    }
  }
  if (!response.ok) {
    const serverMessage =
      data && typeof data === "object" && typeof data.error === "string" ? data.error : ""
    if (response.status === 401 && !String(fullPath).startsWith("/api/v1/auth/")) authSignals.lockForAuth()
    const error = new Error(serverMessage || `HTTP ${response.status}`)
    error.status = response.status
    error.data = data
    throw error
  }
  return data ?? {}
}

function api(path, options) {
  return request(API + path, options)
}

function apiRoot(path, options) {
  return request(API_ROOT + path, options)
}

function applyAuth(status) {
  state.auth.checked = true
  const required = Boolean(status) && status.required === true
  const authenticated = !required || (Boolean(status) && status.authenticated === true)
  state.auth.required = required
  state.auth.authenticated = authenticated
  if (required && !authenticated) authSignals.lockForAuth()
  else authSignals.unlockForAuth()
}

let authOverlay = null

function authGate() {
  if (authOverlay !== null) return authOverlay
  authOverlay = createOverlay({
    doc: typeof document === "undefined" ? null : document,
    surface: () => els.authDrawer,
    escape: false,
  })
  return authOverlay
}

function renderAuth() {
  if (!els.authDrawer) return
  const locked = state.auth.locked && state.auth.required
  const gate = authGate()
  if (locked) gate.open()
  else gate.close()
  setBusy(els.authSubmit, state.auth.busy === true && locked)
}

async function refreshAuth() {
  try {
    applyAuth(await request(AUTH_STATUS_API))
  } catch (error) {
    state.auth.checked = true
    if (error && error.status === 401) authSignals.lockForAuth()
  }
}

async function submitAuth(event) {
  if (event && typeof event.preventDefault === "function") event.preventDefault()
  if (!els.authToken) return
  const token = els.authToken.value.trim()
  if (token === "") {
    if (els.authError) {
      els.authError.hidden = false
      els.authError.textContent = "先填 token"
    }
    return
  }
  state.auth.busy = true
  renderAuth()
  if (els.authError) els.authError.hidden = true
  try {
    await request(AUTH_LOGIN_API, { method: "POST", body: { token } })
    window.location.reload()
  } catch (error) {
    state.auth.busy = false
    renderAuth()
    if (els.authError) {
      els.authError.hidden = false
      els.authError.textContent = error && error.status === 401 ? "token 不正确" : `解锁失败：${messageOf(error)}`
    }
  }
}

const CONNECTION_STATES = {
  live: { mode: "live", label: "已连接" },
  polling: { mode: "polling", label: "轮询中" },
  down: { mode: "down", label: "已断开" },
}

let connStreamLive = null

export function connectionState(ok, live) {
  if (live !== undefined) connStreamLive = live === true
  if (!ok) return CONNECTION_STATES.down
  return connStreamLive === false ? CONNECTION_STATES.polling : CONNECTION_STATES.live
}

let recoveryMode = ""

let lastConnection = { ok: false, live: undefined }

function setRecoveryMode(mode) {
  const next = mode === "retrying" || mode === "offline" || mode === "unauthorized" ? mode : ""
  if (next === recoveryMode) return
  recoveryMode = next
  if (recoveryMode) {
    paintRecovery()
    return
  }
  const conn = connectionState(lastConnection.ok, lastConnection.live)
  if (els.barConn) els.barConn.textContent = conn.label
  for (const grip of document.querySelectorAll(".sheet-grip")) {
    grip.setAttribute("title", conn.label)
    grip.setAttribute("aria-label", conn.label)
  }
  for (const brand of document.querySelectorAll(".side-brand")) {
    brand.setAttribute("title", conn.label)
    brand.setAttribute("aria-label", `ctrl · ${conn.label}`)
  }
  document.body.setAttribute("data-conn", conn.mode)
  document.body.dataset.conn = conn.mode
  document.body.classList.toggle("is-conn-ok", conn.mode === "live")
  document.body.classList.toggle("is-conn-warn", conn.mode === "polling")
  document.body.classList.toggle("is-conn-fail", conn.mode === "down")
}

function paintRecovery() {
  if (!recoveryMode) return
  const label = recoveryMode === "offline" ? "已离线" : recoveryMode === "retrying" ? "重连中" : "需要解锁"
  const mode = recoveryMode === "retrying" ? "polling" : "down"
  if (els.barConn) els.barConn.textContent = label
  for (const grip of document.querySelectorAll(".sheet-grip")) {
    grip.setAttribute("title", label)
    grip.setAttribute("aria-label", label)
  }
  for (const brand of document.querySelectorAll(".side-brand")) {
    brand.setAttribute("title", label)
    brand.setAttribute("aria-label", `ctrl · ${label}`)
  }
  document.body.setAttribute("data-conn", mode)
  document.body.dataset.conn = mode
  document.body.classList.toggle("is-conn-ok", false)
  document.body.classList.toggle("is-conn-warn", mode === "polling")
  document.body.classList.toggle("is-conn-fail", mode === "down")
}

function setConnected(ok, live, error) {
  const conn = connectionState(ok, live)
  lastConnection = { ok: ok === true, live }
  state.connected = ok
  els.barConn.textContent = conn.label
  for (const grip of document.querySelectorAll(".sheet-grip")) {
    grip.setAttribute("title", conn.label)
    grip.setAttribute("aria-label", conn.label)
  }
  for (const brand of document.querySelectorAll(".side-brand")) {
    brand.setAttribute("title", conn.label)
    brand.setAttribute("aria-label", `ctrl · ${conn.label}`)
  }
  document.body.setAttribute("data-conn", conn.mode)
  document.body.dataset.conn = conn.mode
  document.body.classList.toggle("is-conn-ok", conn.mode === "live")
  document.body.classList.toggle("is-conn-warn", conn.mode === "polling")
  document.body.classList.toggle("is-conn-fail", conn.mode === "down")
  try {
    connectionSignals.state(ok === true, live, error)
  } catch {}
  paintRecovery()
}

const TOAST_DWELL_MS = 3600
const TOAST_VISIBLE = 3
const TOAST_CAP = 8
const TOAST_FADE_MS = 120

const toastVisible = []
const toastWaiting = []

let toastLeaving = 0

function toastSettle() {
  if (toastVisible.length === 0 && toastWaiting.length === 0 && toastLeaving === 0) {
    els.toast.hidden = true
    els.toast.classList.remove("show")
  }
}

function toastFill() {
  while (toastVisible.length < TOAST_VISIBLE && toastWaiting.length > 0) toastShow(toastWaiting.shift())
}

function toastShow(text) {
  const el = document.createElement("span")
  el.classList.add("toast-entry")
  el.textContent = text
  el.title = text
  const entry = { text, el, timer: 0 }
  el.addEventListener("click", () => toastRetire(entry, true))
  els.toast.appendChild(el)
  els.toast.hidden = false
  els.toast.classList.add("show")
  toastVisible.push(entry)
  entry.timer = window.setTimeout(() => toastRetire(entry, false), TOAST_DWELL_MS)
  window.requestAnimationFrame(() => el.classList.add("show"))
}

function toastRetire(entry, now) {
  const at = toastVisible.indexOf(entry)
  if (at < 0) return
  toastVisible.splice(at, 1)
  if (entry.timer) window.clearTimeout(entry.timer)
  const el = entry.el
  if (now) {
    el.remove()
    toastSettle()
  } else {
    toastLeaving += 1
    el.classList.remove("show")
    window.setTimeout(() => {
      el.remove()
      toastLeaving -= 1
      toastSettle()
    }, TOAST_FADE_MS)
  }
  toastFill()
}

function toast(message) {
  const text = String(message)
  if (toastVisible.some((entry) => entry.text === text)) return
  if (toastVisible.length + toastWaiting.length >= TOAST_CAP) toastWaiting.shift()
  toastWaiting.push(text)
  toastFill()
}

export { messageOf, request, api, apiRoot, REQUEST_TIMEOUT_MS, LONG_REQUEST_MS, TOAST_DWELL_MS, TOAST_FADE_MS, TOAST_VISIBLE, TOAST_CAP, renderAuth, refreshAuth, submitAuth, setConnected, setRecoveryMode, connectConnection, toast, connectAuthLock }
