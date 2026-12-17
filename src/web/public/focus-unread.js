import { FOCUS_API } from "./constants.js"
import { request, toast, messageOf } from "./api.js"
import { setBusy } from "./web-utils.js"
import { numberOf } from "./time-format.js"
import { state } from "./store.js"
import { unreadFocusRows } from "./focus-read.js"
import { requestNotificationPermission } from "./unread-notify.js"

const focusHooks = { refreshCounts: () => {}, syncTitle: () => {}, openTimeline: () => {}, openFocus: () => {} }

let renderFocusHook = () => {}

let refreshFocusHook = () => Promise.resolve(false)

export function wireFocusDelivery(hooks) {
  const source = hooks && typeof hooks === "object" ? hooks : {}
  if (typeof source.refreshCounts === "function") focusHooks.refreshCounts = source.refreshCounts
  if (typeof source.syncTitle === "function") focusHooks.syncTitle = source.syncTitle
  if (typeof source.openTimeline === "function") focusHooks.openTimeline = source.openTimeline
  if (typeof source.openFocus === "function") focusHooks.openFocus = source.openFocus
}

export function installFocusUnread(deps) {
  const source = deps && typeof deps === "object" ? deps : {}
  if (typeof source.renderFocus === "function") renderFocusHook = source.renderFocus
  if (typeof source.refreshFocus === "function") refreshFocusHook = source.refreshFocus
}

function focusUnreadTally() {
  return unreadFocusRows(Array.isArray(state.focus) ? state.focus : []).length
}

export function openFocusById(id) {
  const key = String(id ?? "").trim()
  if (key === "") return false
  focusHooks.openFocus(key)
  return true
}

export function openTimelineAt(seq) {
  const value = numberOf(seq)
  if (value === null) return false
  focusHooks.openTimeline(Math.trunc(value))
  return true
}

function focusById(id) {
  const key = String(id ?? "").trim()
  if (key === "") return null
  const pool = Array.isArray(state.focus) ? state.focus : []
  return pool.find((entry) => entry !== null && typeof entry === "object" && entry.id === key) || null
}

function markFocusAcked(item, at) {
  if (item === null || typeof item !== "object") return
  item.unread = false
  item.ackedAt = typeof at === "string" && at !== "" ? at : new Date().toISOString()
}

function ackStampOf(reply, id) {
  const item = reply && typeof reply === "object" && reply.item && typeof reply.item === "object" ? reply.item : null
  if (item === null || String(item.id ?? "") !== id) return ""
  return typeof item.ackedAt === "string" ? item.ackedAt : ""
}

function syncUnreadTally() {
  state.focusUnread = focusUnreadTally()
  focusHooks.syncTitle()
}

const ackBusy = new Set()

let ackAllBusy = false

export async function ackFocusItem(id) {
  const key = String(id ?? "").trim()
  if (key === "") return false
  const item = focusById(key)
  if (item !== null && item.unread !== true) return true
  if (ackBusy.has(key)) return false
  ackBusy.add(key)
  try {
    const reply = await request(`${FOCUS_API}/${encodeURIComponent(key)}/ack`, { method: "POST" })
    markFocusAcked(item, ackStampOf(reply, key))
    renderFocusHook()
    syncUnreadTally()
    focusHooks.refreshCounts()
    return true
  } catch {
    return false
  } finally {
    ackBusy.delete(key)
  }
}

export async function ackAllUnread(button) {
  const unread = unreadFocusRows(Array.isArray(state.focus) ? state.focus : [])
  if (unread.length === 0) return true
  if (ackAllBusy) return false
  void requestNotificationPermission()
  ackAllBusy = true
  setBusy(button, true)
  try {
    const reply = await request(`${FOCUS_API}/ack`, { method: "POST" })
    const at = reply && typeof reply === "object" && typeof reply.ackedAt === "string" ? reply.ackedAt : ""
    for (const item of unread) markFocusAcked(item, at)
    renderFocusHook()
    syncUnreadTally()
    focusHooks.refreshCounts()
    void refreshFocusHook()
    return true
  } catch (error) {
    toast(`没能全部标已读：${messageOf(error)}`)
    return false
  } finally {
    ackAllBusy = false
    setBusy(button, false)
  }
}

export async function acknowledgeUnreadItem(id, button) {
  const asked = requestNotificationPermission()
  setBusy(button, true)
  let acked = false
  try {
    acked = await ackFocusItem(id)
  } finally {
    setBusy(button, false)
  }
  await asked
  return acked
}
