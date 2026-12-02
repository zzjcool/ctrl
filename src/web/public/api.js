import { API, API_ROOT, AUTH_STATUS_API, AUTH_LOGIN_API } from "./constants.js"
import { state, els } from "./store.js"

const authSignals = { lockForAuth: () => {}, unlockForAuth: () => {} }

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

async function request(fullPath, options) {
  const init = {
    method: (options && options.method) || "GET",
    headers: { accept: "application/json" },
  }
  if (options && options.body !== undefined) {
    init.headers["content-type"] = "application/json"
    init.body = JSON.stringify(options.body)
  }
  const response = await fetch(fullPath, init)
  const raw = await response.text()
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
    if (response.status === 401 && !String(fullPath).startsWith("/api/auth/")) authSignals.lockForAuth()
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

function renderAuth() {
  if (!els.authDrawer) return
  const locked = state.auth.locked && state.auth.required
  els.authDrawer.hidden = !locked
  if (els.authSubmit) els.authSubmit.disabled = state.auth.busy === true && locked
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
      els.authError.textContent = error && error.status === 401 ? "token 不对" : `解锁失败：${messageOf(error)}`
    }
  }
}

function setConnected(ok) {
  state.connected = ok
  els.connDot.className = ok ? "dot dot-ok" : "dot dot-fail"
  els.connText.textContent = ok ? "已连接" : "连接断开"
  els.connText.classList.toggle("is-fail", !ok)
  els.barConn.textContent = ok ? "已连接" : "连接断开"
  document.body.classList.toggle("is-conn-fail", !ok)
}

let toastTimer = 0
function toast(message) {
  els.toast.textContent = String(message)
  els.toast.hidden = false
  els.toast.classList.add("show")
  window.clearTimeout(toastTimer)
  toastTimer = window.setTimeout(() => {
    els.toast.classList.remove("show")
    els.toast.hidden = true
  }, 3600)
}

export { messageOf, request, api, apiRoot, applyAuth, renderAuth, refreshAuth, submitAuth, setConnected, toastTimer, toast, connectAuthLock }
