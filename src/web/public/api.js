import { t, getLocale, hasTranslation, onLocaleChange } from "./i18n.js"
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
  const data = error && typeof error === "object" ? error.data : null
  if (data && typeof data === "object" && typeof data.code === "string") {
    const code = data.code
    const key = hasTranslation(code) ? code : hasTranslation(`error.${code}`) ? `error.${code}` : ""
    if (key !== "") {
      const params = Array.isArray(data.params) ? data.params : data.params && typeof data.params === "object" ? data.params : undefined
      const text = t(key, params)
      if (text !== key) return text
    }
  }
  if (error && typeof error.message === "string" && error.message) return error.message
  return String(error)
}

const REQUEST_TIMEOUT_MS = 20_000

const LONG_REQUEST_MS = 30 * 60 * 1000

const GET_CACHE_LIMIT = 80

const getCache = new Map()

function clearRequestCache() {
  getCache.clear()
}

onLocaleChange(() => {
  clearRequestCache()
})

function cacheRead(key, touch) {
  const entry = getCache.get(key)
  if (entry === undefined) return null
  if (touch === true) {
    getCache.delete(key)
    getCache.set(key, entry)
  }
  return entry
}

function cacheWrite(key, etag, data) {
  if (getCache.has(key)) getCache.delete(key)
  getCache.set(key, { etag, data })
  while (getCache.size > GET_CACHE_LIMIT) {
    const oldest = getCache.keys().next().value
    if (oldest === undefined) break
    getCache.delete(oldest)
  }
}

function freezeData(value) {
  if (value === null || typeof value !== "object" || Object.isFrozen(value)) return value
  if (Array.isArray(value)) {
    for (const item of value) freezeData(item)
  } else {
    for (const key of Object.keys(value)) freezeData(value[key])
  }
  return Object.freeze(value)
}

function headerValue(response, name) {
  const headers = response && response.headers
  if (!headers) return ""
  if (typeof headers.get === "function") {
    try {
      const value = headers.get(name)
      return typeof value === "string" ? value : ""
    } catch {
      return ""
    }
  }
  if (typeof headers === "object") {
    const wanted = name.toLowerCase()
    for (const key of Object.keys(headers)) {
      if (key.toLowerCase() !== wanted) continue
      const value = headers[key]
      return typeof value === "string" ? value : ""
    }
  }
  return ""
}

function timeoutOf(options) {
  const asked = options && Number(options.timeoutMs)
  if (Number.isFinite(asked) && asked > 0) return asked
  return REQUEST_TIMEOUT_MS
}

function timeoutError(ms) {
  const error = new Error(t("api.request-timed-out-no-response-within-0-secon", [Math.max(1, Math.round(ms / 1000))]))
  error.code = "timeout"
  error.timeoutMs = ms
  return error
}

function abortState(options) {
  const controller = new AbortController()
  const external = options && options.signal
  let detach = null
  if (external) {
    if (external.aborted) controller.abort()
    else if (typeof external.addEventListener === "function") {
      detach = () => controller.abort()
      external.addEventListener("abort", detach, { once: true })
    }
  }
  return {
    controller,
    detach: () => {
      if (external && detach !== null && typeof external.removeEventListener === "function") external.removeEventListener("abort", detach)
    },
  }
}

async function exchange(fullPath, method, isGet, cacheKey, hasBody, bodyText, deadline, signal) {
  let retried = false
  while (true) {
    const cached = isGet ? cacheRead(cacheKey, false) : null
    const headers = { accept: "application/json", "accept-language": getLocale() }
    if (hasBody) headers["content-type"] = "application/json"
    if (cached !== null && cached.etag !== "") headers["if-none-match"] = cached.etag
    const init = { method, headers, ...(hasBody ? { body: bodyText } : {}), signal }
    const response = await Promise.race([fetch(fullPath, init), deadline])
    if (response.status === 304) {
      const current = isGet ? cacheRead(cacheKey, true) : null
      if (current !== null) return { cached: current }
      if (!retried) {
        retried = true
        continue
      }
      return { response, raw: "" }
    }
    return { response, raw: await Promise.race([response.text(), deadline]) }
  }
}

async function request(fullPath, options) {
  const method = (options && options.method) || "GET"
  const isGet = String(method).toUpperCase() === "GET"
  const cacheKey = isGet ? String(fullPath) : ""
  const hasBody = Boolean(options) && options.body !== undefined
  const bodyText = hasBody ? JSON.stringify(options.body) : undefined
  const timeoutMs = timeoutOf(options)
  const abort = abortState(options)
  let timer = null
  let expired = false
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => {
      expired = true
      reject(timeoutError(timeoutMs))
      abort.controller.abort()
    }, timeoutMs)
  })
  let result
  try {
    result = await exchange(fullPath, method, isGet, cacheKey, hasBody, bodyText, deadline, abort.controller.signal)
  } catch (error) {
    throw expired ? timeoutError(timeoutMs) : error
  } finally {
    clearTimeout(timer)
    abort.detach()
  }
  if (result.cached) return result.cached.data
  const { response, raw } = result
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
    if (response.status === 401) {
      clearRequestCache()
      if (!String(fullPath).startsWith("/api/v1/auth/")) authSignals.lockForAuth()
    }
    const error = new Error(serverMessage || `HTTP ${response.status}`)
    error.status = response.status
    error.data = data
    if (data && typeof data === "object" && typeof data.code === "string") error.code = data.code
    throw error
  }
  const value = data ?? {}
  if (isGet) {
    const etag = headerValue(response, "etag").trim()
    if (etag !== "") {
      const cached = freezeData(value)
      cacheWrite(cacheKey, etag, cached)
      return cached
    }
    getCache.delete(cacheKey)
  }
  return value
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
  if (required && !authenticated) {
    clearRequestCache()
    authSignals.lockForAuth()
  } else authSignals.unlockForAuth()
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
      els.authError.textContent = t("api.fill-in-the-token-first")
    }
    return
  }
  state.auth.busy = true
  renderAuth()
  if (els.authError) els.authError.hidden = true
  try {
    await request(AUTH_LOGIN_API, { method: "POST", body: { token } })
    clearRequestCache()
    window.location.reload()
  } catch (error) {
    clearRequestCache()
    state.auth.busy = false
    renderAuth()
    if (els.authError) {
      els.authError.hidden = false
      els.authError.textContent = error && error.status === 401 ? t("api.incorrect-token") : t("api.unlock-failed-0", [messageOf(error)])
    }
  }
}

let CONNECTION_STATES = {
  live: { mode: "live", label: t("api.connected") },
  polling: { mode: "polling", label: t("api.polling") },
  down: { mode: "down", label: t("api.disconnected") },
}
onLocaleChange(() => { CONNECTION_STATES = {
  live: { mode: "live", label: t("api.connected") },
  polling: { mode: "polling", label: t("api.polling") },
  down: { mode: "down", label: t("api.disconnected") },
} })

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
  const label = recoveryMode === "offline" ? t("api.offline") : recoveryMode === "retrying" ? t("api.reconnecting") : t("api.unlock-required")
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

function repaintConnection() {
  if (typeof document === "undefined") return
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
  if (document.body) {
    document.body.setAttribute("data-conn", conn.mode)
    document.body.dataset.conn = conn.mode
    document.body.classList.toggle("is-conn-ok", conn.mode === "live")
    document.body.classList.toggle("is-conn-warn", conn.mode === "polling")
    document.body.classList.toggle("is-conn-fail", conn.mode === "down")
  }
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

export { messageOf, repaintConnection, request, api, apiRoot, clearRequestCache, GET_CACHE_LIMIT, REQUEST_TIMEOUT_MS, LONG_REQUEST_MS, TOAST_DWELL_MS, TOAST_FADE_MS, TOAST_VISIBLE, TOAST_CAP, renderAuth, refreshAuth, submitAuth, setConnected, setRecoveryMode, connectConnection, toast, connectAuthLock }
